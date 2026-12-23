#include "../../native/app-backup/mac/delivery.h"
#include <assert.h>
#include <stdlib.h>

int main(void) {
    const char *id = "01234567-89ab-cdef-0123-456789abcdef";
    const char *file = "01234567-89ab-cdef-0123-456789abcdef.dmg";
    const char *folder = "11111111-2222-3333-4444-555555555555";
    assert(validFile(id, "dmg", 1024));
    assert(!validFile("../not-an-id", "pkg", 1024));
    assert(!validFile(id, "dmg/other", 1024));
    assert(!validFile(id, "pkg", 2147483649ULL));
    int base = open(".", O_DIRECTORY | O_RDONLY);
    uid_t owner = getuid();
    assert(trustedDir(base, owner));
    assert(!trustedDir(base, owner + 1));
    Deliveries set = {0};
    time_t since = time(NULL) - 1;
    assert(refreshJobs(&set, base, owner, since) && set.count == 0);
    assert(!mkdirat(base, folder, 0700));
    assert(!symlinkat(folder, base, "aaaaaaaa-2222-3333-4444-555555555555"));
    assert(refreshJobs(&set, base, owner, since) && set.count == 1);
    int job = set.jobs[0];
    int fd = openat(job, file, O_RDWR | O_CREAT | O_EXCL, 0600);
    assert(fd >= 0);
    assert(!ftruncate(fd, 1000));
    assert(findDelivery(&set, id, "dmg", 1024, owner, since) == -1);
    assert(!ftruncate(fd, 1024));
    assert(findDelivery(&set, id, "pkg", 1024, owner, since) == -1);
    assert(findDelivery(&set, id, "dmg", 1024, owner + 1, since) == -1);
    assert(findDelivery(&set, id, "dmg", 1024, owner, since + 100) == -1);
    assert(!fchmod(fd, 0666));
    assert(findDelivery(&set, id, "dmg", 1024, owner, since) == -1);
    assert(!fchmod(fd, 0600));
    assert(!linkat(job, file, job, "hardlink", 0));
    assert(findDelivery(&set, id, "dmg", 1024, owner, since) == -1);
    assert(!unlinkat(job, "hardlink", 0));
    close(fd);
    int match = findDelivery(&set, id, "dmg", 1024, owner, since);
    assert(match >= 0 && (fcntl(match, F_GETFL) & O_ACCMODE) == O_RDONLY);
    assert(!renameat(job, file, job, "original"));
    assert(!symlinkat("original", job, file));
    assert(findDelivery(&set, id, "dmg", 1024, owner, since) == -1);
    assert(!unlinkat(job, "original", 0));
    char buf[1024];
    assert(read(match, buf, sizeof buf) == sizeof buf);
    close(match);
    clearJobs(&set);
    close(base);
}
