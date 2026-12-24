#import <Foundation/Foundation.h>
#import <Security/Security.h>
#import <ServiceManagement/ServiceManagement.h>
#import <CommonCrypto/CommonDigest.h>
#import <xpc/xpc.h>
#import <stdatomic.h>
#import "delivery.h"

#define SERVICE "com.tenuvault.desktop.capture"
#define PUBLISHER "anchor apple generic and certificate leaf[subject.OU] = \"D259ULY2B4\""
enum { Invalid = 11, ApprovalNeeded = 12, Denied = 13, Expired = 14 };
static AuthorizationItem admin = { "system.privilege.admin", 0, NULL, 0 };
static AuthorizationRights rights = { 1, &admin };

// Both XPC peers must be the same signed executable. An unsigned build cannot
// register or use the service, even with access to the service name.
static NSString *peerRequirement(void) {
    SecCodeRef self = NULL;
    SecRequirementRef publisher = NULL;
    CFDictionaryRef info = NULL;
    NSString *result = nil;
    if (!SecCodeCopySelf(kSecCSDefaultFlags, &self) &&
        !SecRequirementCreateWithString(CFSTR(PUBLISHER), 0, &publisher) &&
        !SecCodeCheckValidity(self, kSecCSStrictValidate, publisher) &&
        !SecCodeCopySigningInformation(self, kSecCSSigningInformation, &info)) {
        NSData *hash = ((__bridge NSDictionary *)info)[(__bridge NSString *)kSecCodeInfoUnique];
        if (hash.length == 20) {
            NSMutableString *hex = [NSMutableString string];
            const unsigned char *p = hash.bytes;
            for (NSUInteger i=0; i<hash.length; i++) [hex appendFormat:@"%02x", p[i]];
            result = [NSString stringWithFormat:@"cdhash H\"%@\"", hex];
        }
    }
    if (info) CFRelease(info);
    if (publisher) CFRelease(publisher);
    if (self) CFRelease(self);
    return result;
}

static bool desktopParent(pid_t parent) {
    SecCodeRef code = NULL;
    SecRequirementRef requirement = NULL;
    NSDictionary *attrs = @{(__bridge NSString *)kSecGuestAttributePid:@(parent)};
    bool ok = !SecCodeCopyGuestWithAttributes(NULL, (__bridge CFDictionaryRef)attrs, 0, &code) &&
        !SecRequirementCreateWithString(CFSTR(PUBLISHER " and identifier \"com.tenuvault.desktop\""), 0, &requirement) &&
        !SecCodeCheckValidity(code, kSecCSStrictValidate, requirement);
    if (code) CFRelease(code);
    if (requirement) CFRelease(requirement);
    return ok;
}

// A synchronous XPC wait doesn't write to stdout. Watch the desktop process
// directly so a crash also closes the XPC connection and stops the root scan.
static dispatch_source_t monitorParent(pid_t parent) {
    if (parent <= 1 || getppid() != parent) return nil;
    dispatch_source_t monitor = dispatch_source_create(DISPATCH_SOURCE_TYPE_PROC, parent,
        DISPATCH_PROC_EXIT, dispatch_get_global_queue(QOS_CLASS_DEFAULT, 0));
    if (!monitor) return nil;
    dispatch_source_set_registration_handler(monitor, ^{
        if (getppid() != parent) _exit(Invalid);
    });
    dispatch_source_set_event_handler(monitor, ^{ _exit(Invalid); });
    dispatch_activate(monitor);
    if (getppid() != parent) { dispatch_source_cancel(monitor); return nil; }
    return monitor;
}

static bool authorized(xpc_object_t request) {
    size_t length = 0;
    const void *data = xpc_dictionary_get_data(request, "approval", &length);
    if (!data || length != sizeof(AuthorizationExternalForm)) return false;
    AuthorizationExternalForm form;
    memcpy(&form, data, length);
    AuthorizationRef auth = NULL;
    OSStatus status = AuthorizationCreateFromExternalForm(&form, &auth);
    memset_s(&form, sizeof form, 0, sizeof form);
    if (status) return false;
    status = AuthorizationCopyRights(auth, &rights, NULL, kAuthorizationFlagDefaults, NULL);
    AuthorizationFree(auth, kAuthorizationFlagDestroyRights);
    return status == errAuthorizationSuccess;
}

static int waitForFile(xpc_object_t request, atomic_bool *disconnected) {
    const char *id = xpc_dictionary_get_string(request, "id");
    const char *ext = xpc_dictionary_get_string(request, "extension");
    uint64_t bytes = xpc_dictionary_get_uint64(request, "size");
    if (!validFile(id, ext, bytes) || !authorized(request)) return -Denied;

    // launchd runs the service in the system domain. Resolve root's own temp
    // directory via Darwin, never via an environment variable or an IPC path.
    char temp[PATH_MAX], resolved[PATH_MAX];
    size_t length = confstr(_CS_DARWIN_USER_TEMP_DIR, temp, sizeof temp);
    if (!length || length > sizeof temp || !realpath(temp, resolved) ||
        strncmp(resolved, "/private/var/folders/", strlen("/private/var/folders/"))) return -Invalid;
    int root = open(resolved, O_DIRECTORY | O_NOFOLLOW_ANY | O_RDONLY | O_CLOEXEC);
    if (!trustedDir(root, 0)) { if (root >= 0) close(root); return -Invalid; }
    time_t since = time(NULL) - 1;
    uint64_t start = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW);
    Deliveries set = {0};
    int base = -1, result = -Expired;
    while (!atomic_load(disconnected) && clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)-start < 900000000000ULL) {
        if (base < 0) {
            base = openat(root, "com.microsoft.intuneMDMAgent", O_DIRECTORY | O_NOFOLLOW | O_RDONLY | O_CLOEXEC);
            if (base < 0 && errno == ENOENT) { usleep(50000); continue; }
        }
        if (!trustedDir(base, 0) || !refreshJobs(&set, base, 0, since)) { result = -Invalid; break; }
        int fd = findDelivery(&set, id, ext, bytes, 0, since);
        if (fd >= 0) { result = fd; break; }
        if (fd == -2) { result = -Invalid; break; }
        usleep(set.count ? 10000 : 50000);
    }
    clearJobs(&set);
    if (base >= 0) close(base);
    close(root);
    return result;
}

// Serialize connection accounting on the main queue. Allow launchd to start
// a fresh binary after updates, instead of keeping an idle root process alive.
static unsigned clients, generation;
static void exitWhenIdle(void) {
    unsigned current = ++generation;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 15 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (!clients && generation == current) _exit(0);
    });
}

static void serve(NSString *requirement) {
    xpc_connection_t listener = xpc_connection_create_mach_service(SERVICE, dispatch_get_main_queue(), XPC_CONNECTION_MACH_SERVICE_LISTENER);
    if (!listener || xpc_connection_set_peer_code_signing_requirement(listener, requirement.UTF8String)) exit(Invalid);
    static atomic_bool busy;
    xpc_connection_set_event_handler(listener, ^(xpc_object_t peer) {
        if (xpc_get_type(peer) != XPC_TYPE_CONNECTION) return;
        clients++;
        xpc_connection_set_target_queue(peer, dispatch_get_main_queue());
        __block atomic_bool closed = false;
        __block bool used = false;
        xpc_connection_set_event_handler(peer, ^(xpc_object_t msg) {
            if (xpc_get_type(msg) == XPC_TYPE_ERROR) {
                atomic_store(&closed, true);
                if (msg == XPC_ERROR_CONNECTION_INVALID) {
                    if (--clients == 0) exitWhenIdle();
                } else xpc_connection_cancel(peer);
                return;
            }
            if (used || xpc_get_type(msg) != XPC_TYPE_DICTIONARY || atomic_exchange(&busy, true)) {
                xpc_connection_cancel(peer); return;
            }
            used = true;
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
                xpc_object_t reply = xpc_dictionary_create_reply(msg);
                if (reply) {
                    int fd = waitForFile(msg, &closed);
                    if (fd >= 0) { xpc_dictionary_set_fd(reply, "installer", fd); close(fd); }
                    else xpc_dictionary_set_int64(reply, "error", -fd);
                    xpc_connection_send_message(peer, reply);
                }
                atomic_store(&busy, false);
            });
        });
        xpc_connection_resume(peer);
    });
    exitWhenIdle();
    xpc_connection_resume(listener);
    dispatch_main();
}

// Only the unprivileged broker streams to the parent. A held descriptor survives
// cleanup by Installer. Never stage plaintext, open an output path or execute it.
static int streamFile(int fd, uint64_t bytes) {
    struct stat before, after;
    if (fstat(fd, &before) || !S_ISREG(before.st_mode) || before.st_size != (off_t)bytes) return Invalid;
    CC_SHA256_CTX hash;
    CC_SHA256_Init(&hash);
    unsigned char data[65536], digest[CC_SHA256_DIGEST_LENGTH];
    while (bytes) {
        ssize_t n = read(fd, data, MIN(bytes, sizeof data));
        if (n <= 0 || fwrite(data, 1, n, stdout) != (size_t)n) return Invalid;
        CC_SHA256_Update(&hash, data, (CC_LONG)n);
        bytes -= n;
    }
    if (read(fd, data, 1) != 0 || fstat(fd, &after) || after.st_size != before.st_size ||
        before.st_mtimespec.tv_sec != after.st_mtimespec.tv_sec || before.st_mtimespec.tv_nsec != after.st_mtimespec.tv_nsec) return Invalid;
    CC_SHA256_Final(digest, &hash);
    return fwrite(digest, 1, sizeof digest, stdout) == sizeof digest && !fflush(stdout) ? 0 : Invalid;
}

static int prepareDaemon(SMAppServiceStatus status, SMAppServiceStatus (^registerDaemon)(void)) {
    // macOS can report NotFound for a valid bundled plist with no registration
    // record yet. Only a registered service can be waiting for user approval.
    if (status == SMAppServiceStatusNotRegistered || status == SMAppServiceStatusNotFound)
        status = registerDaemon();
    if (status == SMAppServiceStatusRequiresApproval) return ApprovalNeeded;
    return status == SMAppServiceStatusEnabled ? 0 : Invalid;
}

static int broker(NSString *requirement, const char *id, const char *ext, uint64_t bytes) {
    pid_t parent = getppid();
    if (!validFile(id, ext, bytes) || !desktopParent(parent) || isatty(STDOUT_FILENO)) return Invalid;
    __attribute__((objc_precise_lifetime)) dispatch_source_t monitor = monitorParent(parent);
    if (!monitor) return Invalid;
    SMAppService *service = [SMAppService daemonServiceWithPlistName:@SERVICE ".plist"];
    int registration = prepareDaemon(service.status, ^SMAppServiceStatus{
        BOOL registered = [service registerAndReturnError:nil];
        SMAppServiceStatus status = service.status;
        if (!registered && status != SMAppServiceStatusRequiresApproval) return SMAppServiceStatusNotRegistered;
        return status;
    });
    if (registration) return registration;
    AuthorizationRef auth = NULL;
    if (AuthorizationCreate(&rights, NULL, kAuthorizationFlagInteractionAllowed | kAuthorizationFlagExtendRights, &auth)) return Denied;
    AuthorizationExternalForm form;
    if (AuthorizationMakeExternalForm(auth, &form)) { AuthorizationFree(auth, kAuthorizationFlagDestroyRights); return Denied; }
    xpc_connection_t servicePort = xpc_connection_create_mach_service(SERVICE, NULL, XPC_CONNECTION_MACH_SERVICE_PRIVILEGED);
    if (!servicePort || xpc_connection_set_peer_code_signing_requirement(servicePort, requirement.UTF8String)) return Invalid;
    xpc_connection_set_event_handler(servicePort, ^(xpc_object_t event) { (void)event; });
    xpc_connection_resume(servicePort);
    xpc_object_t request = xpc_dictionary_create_empty();
    xpc_dictionary_set_data(request, "approval", &form, sizeof form);
    memset_s(&form, sizeof form, 0, sizeof form);
    xpc_dictionary_set_string(request, "id", id);
    xpc_dictionary_set_string(request, "extension", ext);
    xpc_dictionary_set_uint64(request, "size", bytes);
    if (putchar(1) == EOF || fflush(stdout)) return Invalid;
    xpc_object_t reply = xpc_connection_send_message_with_reply_sync(servicePort, request);
    AuthorizationFree(auth, kAuthorizationFlagDestroyRights);
    xpc_connection_cancel(servicePort);
    if (xpc_get_type(reply) != XPC_TYPE_DICTIONARY) return Invalid;
    int error = (int)xpc_dictionary_get_int64(reply, "error");
    if (error) return error;
    int fd = xpc_dictionary_dup_fd(reply, "installer");
    if (fd < 0) return Invalid;
    int status = streamFile(fd, bytes);
    close(fd);
    return status;
}

int main(int argc, char **argv) {
    @autoreleasepool {
        NSString *requirement = peerRequirement();
        if (!requirement) return Invalid;
        if (argc == 2 && !strcmp(argv[1], "--service") && getuid() == 0 && geteuid() == 0) serve(requirement);
        if (argc != 4 || geteuid() == 0) return Invalid;
        char *end;
        uint64_t bytes = strtoull(argv[3], &end, 10);
        if (*end) return Invalid;
        alarm(1250);
        return broker(requirement, argv[1], argv[2], bytes);
    }
}
