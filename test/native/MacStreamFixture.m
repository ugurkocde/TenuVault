// Exercise the real unprivileged descriptor reader in an isolated test directory.
// This test binary has no service registration or approval entry point.
#define main unused_capture_main
#include "../../native/app-backup/mac/main.m"
#undef main

int main(int argc, char **argv) {
    if (argc == 2 && !strcmp(argv[1], "--registration")) {
        __block int calls = 0;
        __block SMAppServiceStatus result = SMAppServiceStatusRequiresApproval;
        SMAppServiceStatus (^attempt)(void) = ^{ calls++; return result; };
        if (prepareDaemon(SMAppServiceStatusNotFound, attempt) != ApprovalNeeded || calls != 1) return 1;
        if (prepareDaemon(SMAppServiceStatusRequiresApproval, attempt) != ApprovalNeeded || calls != 1) return 2;
        if (prepareDaemon(SMAppServiceStatusEnabled, attempt) != 0 || calls != 1) return 3;
        result = SMAppServiceStatusEnabled;
        if (prepareDaemon(SMAppServiceStatusNotRegistered, attempt) != 0 || calls != 2) return 4;
        result = SMAppServiceStatusNotFound;
        if (prepareDaemon(SMAppServiceStatusNotFound, attempt) != Invalid || calls != 3) return 5;
        result = SMAppServiceStatusNotRegistered;
        if (prepareDaemon(SMAppServiceStatusNotRegistered, attempt) != Invalid || calls != 4) return 6;
        return 0;
    }
    if (argc == 2 && !strcmp(argv[1], "--watch-parent")) {
        __attribute__((objc_precise_lifetime)) dispatch_source_t monitor = monitorParent(getppid());
        if (!monitor || fputs("watching\n", stderr) == EOF || fflush(stderr)) return 1;
        sleep(5);
        puts("orphaned");
        return 1;
    }
    if (argc != 4 || geteuid() == 0) return 1;
    char path[PATH_MAX];
    if (!realpath(argv[0], path)) return 1;
    char *file = strrchr(path, '/');
    if (!file || strlen(file) < strlen("/fixture")) return 1;
    strcpy(file, "/fixture");
    int fd = open(path, O_RDONLY | O_NOFOLLOW);
    if (fd < 0 || putchar(1) == EOF || fflush(stdout)) return 1;
    int result = streamFile(fd, strtoull(argv[3], NULL, 10));
    close(fd);
    return result;
}
