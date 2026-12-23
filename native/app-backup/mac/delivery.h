// Look only for the authorized Graph file ID, directly inside a fresh Intune delivery.
// No writable handles, paths from the client, mounted images or installed applications.
#include <dirent.h>
#include <fcntl.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include <stdint.h>
#include <time.h>
#include <sys/stat.h>
#include <unistd.h>
#include <uuid/uuid.h>

static bool validFile(const char *id, const char *extension, uint64_t bytes) {
    uuid_t uuid;
    return id && strlen(id) == 36 && !uuid_parse(id, uuid) && extension &&
        (!strcmp(extension, "pkg") || !strcmp(extension, "dmg")) && bytes >= 29 && bytes <= 2147483648ULL;
}

static bool trustedDir(int fd, uid_t owner) {
    struct stat s;
    return fd >= 0 && !fstat(fd, &s) && S_ISDIR(s.st_mode) && s.st_uid == owner && !(s.st_mode & 0022);
}

static bool trustedFile(int fd, uid_t owner, uint64_t bytes, time_t since) {
    struct stat s;
    return fd >= 0 && !fstat(fd, &s) && S_ISREG(s.st_mode) && s.st_uid == owner &&
        s.st_nlink == 1 && !(s.st_mode & 0022) && s.st_size == (off_t)bytes && s.st_birthtime >= since;
}

typedef struct {
    int jobs[64];
    size_t count;
    struct timespec modified;
} Deliveries;

static void clearJobs(Deliveries *set) {
    while (set->count) close(set->jobs[--set->count]);
}

// Rebuild the bounded descriptor list only when a delivery directory changes.
// The installer can disappear in less time than it takes to rescan old jobs.
static bool refreshJobs(Deliveries *set, int base, uid_t owner, time_t since) {
    struct stat s;
    if (fstat(base, &s)) return false;
    if (s.st_mtimespec.tv_sec == set->modified.tv_sec && s.st_mtimespec.tv_nsec == set->modified.tv_nsec) return true;
    set->modified = s.st_mtimespec;
    clearJobs(set);
    int copy = openat(base, ".", O_DIRECTORY | O_RDONLY | O_CLOEXEC);
    if (copy < 0) return false;
    DIR *dir = fdopendir(copy);
    if (!dir) { close(copy); return false; }
    struct dirent *entry;
    bool ok = true;
    while ((entry = readdir(dir))) {
        uuid_t uuid;
        if (uuid_parse(entry->d_name, uuid) || fstatat(base, entry->d_name, &s, AT_SYMLINK_NOFOLLOW) ||
            !S_ISDIR(s.st_mode) || s.st_birthtime < since) continue;
        int job = openat(base, entry->d_name, O_DIRECTORY | O_NOFOLLOW | O_RDONLY | O_CLOEXEC);
        if (!trustedDir(job, owner)) { if (job >= 0) close(job); continue; }
        if (set->count == sizeof(set->jobs)/sizeof(int)) { close(job); ok = false; break; }
        set->jobs[set->count++] = job;
    }
    closedir(dir);
    return ok;
}

static int findDelivery(Deliveries *set, const char *id, const char *ext, uint64_t bytes, uid_t owner, time_t since) {
    if (!validFile(id, ext, bytes)) return -1;
    char filename[48];
    snprintf(filename, sizeof filename, "%s.%s", id, ext);
    int match = -1;
    for (size_t i = 0; i < set->count; i++) {
        int fd = openat(set->jobs[i], filename, O_NOFOLLOW | O_NONBLOCK | O_RDONLY | O_CLOEXEC);
        if (fd < 0) continue;
        if (!trustedFile(fd, owner, bytes, since)) { close(fd); continue; }
        if (match >= 0) { close(match); close(fd); return -2; }
        match = fd;
    }
    return match;
}
