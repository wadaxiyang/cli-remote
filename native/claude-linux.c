// Linux-only, non-setuid Claude launcher. Build statically. No IPC protocol on stdout.
#define _GNU_SOURCE
#include <errno.h>
#include <dirent.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

#define ACCOUNT "home/claude/.claude"
#define PROJECTS ACCOUNT "/projects"
#define SAFE (MS_NOSUID | MS_NODEV)
#define DATA (SAFE | MS_NOEXEC)

static void fail(const char *step) {
    fprintf(stderr, "cli-remote: Claude Linux isolation failed (%s, errno %d)\n", step, errno);
    _exit(126);
}
#define CHECK(call) do { if ((call) < 0) fail(#call); } while (0)

static void file(const char *name, const char *text, int flags) {
    int fd = open(name, O_WRONLY | O_CLOEXEC | O_NOFOLLOW | flags, 0600);
    if (fd < 0 || write(fd, text, strlen(text)) != (ssize_t)strlen(text)) fail("write");
    CHECK(close(fd));
}

static void create(const char *name, const char *text) {
    file(name, text, O_CREAT | O_EXCL);
}

static void directory(const char *path) {
    CHECK(mkdir(path, 0700));
}

static void private_state(const char *path) {
    struct stat st;
    if (lstat(path, &st) || !S_ISDIR(st.st_mode)) fail("account directory");
    CHECK(mount("tmpfs", path, "tmpfs", DATA, "size=16m,mode=0700"));
}

static void bind_path(const char *src, const char *dest, unsigned long flags) {
    CHECK(mount(src, dest, NULL, MS_BIND, NULL));
    CHECK(mount(NULL, dest, NULL, MS_BIND | MS_REMOUNT | MS_NOSUID | flags, NULL));
}

static void bind_file(const char *src, const char *dest, unsigned long flags) {
    create(dest, "");
    bind_path(src, dest, flags);
}

static int digest(const char *s) {
    return s && strlen(s) == 64 && strspn(s, "0123456789abcdef") == 64;
}

static void path(const char *s, int dir) {
    char resolved[PATH_MAX];
    struct stat st;
    if (!s || !realpath(s, resolved) || strcmp(s, resolved) || !strncmp(s, "/mnt/", 5) ||
        !strcmp(s, "/mnt") || stat(s, &st) < 0 || !(dir ? S_ISDIR(st.st_mode) : S_ISREG(st.st_mode)))
        fail("noncanonical source");
}

static void enter(uid_t uid, gid_t gid) {
    char map[64];
    CHECK(unshare(CLONE_NEWUSER));
    snprintf(map, sizeof map, "%u %u 1\n", uid, uid);
    file("/proc/self/uid_map", map, 0);
    file("/proc/self/setgroups", "deny", 0);
    snprintf(map, sizeof map, "%u %u 1\n", gid, gid);
    file("/proc/self/gid_map", map, 0);
    // Networking stays on the center's existing route.
    CHECK(unshare(CLONE_NEWNS | CLONE_NEWUTS | CLONE_NEWPID | CLONE_NEWIPC));
    CHECK(mount(NULL, "/", NULL, MS_REC | MS_PRIVATE, NULL));
}

// Check the mounted view itself. Do not emit identifiers or host paths.
static const char *spaces[] = { "user", "mnt", "uts", "pid", "ipc" };
#define SPACES (sizeof spaces / sizeof *spaces)

static ino_t inode(const char *path) {
    struct stat st;
    CHECK(stat(path, &st));
    return st.st_ino;
}

static ino_t ns_inode(const char *space) {
    char path[64];
    snprintf(path, sizeof path, "/proc/self/ns/%s", space);
    return inode(path);
}

static void expect_text(const char *path, const char *expected) {
    char buf[128];
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    CHECK(fd);
    ssize_t n = read(fd, buf, sizeof buf);
    if (n != (ssize_t)strlen(expected) || memcmp(buf, expected, n)) fail("private identity");
    CHECK(close(fd));
}

static void verify_view(const char *id, const ino_t before[], const char *scope) {
    for (size_t i = 0; i < SPACES; ++i)
        if (ns_inode(spaces[i]) == before[i]) fail(spaces[i]);
    if (prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0) != 1) fail("no_new_privs");
    char text[64], name[64];
    snprintf(text, sizeof text, "cc-%.12s", id+32);
    CHECK(gethostname(name, sizeof name));
    if (strcmp(name, text)) fail("UTS");
    strcat(text, "\n");
    expect_text("/etc/hostname", text);
    snprintf(text, sizeof text, "%.32s\n", id);
    expect_text("/etc/machine-id", text);
    expect_text("/var/lib/dbus/machine-id", text);
    struct statvfs fs;
    CHECK(statvfs("/claude", &fs));
    if (!(fs.f_flag & ST_RDONLY)) fail("writable CLI");
    struct stat base, temp;
    CHECK(stat("/" ACCOUNT, &base));
    CHECK(stat("/tmp", &temp));
    if (base.st_dev == temp.st_dev) fail("temporary directory");
    DIR *dir = opendir("/" PROJECTS);
    if (!dir) fail("project view");
    int found = 0;
    errno = 0;
    for (struct dirent *item; (item = readdir(dir));) {
        if (!strcmp(item->d_name, ".") || !strcmp(item->d_name, "..")) continue;
        if (!scope || strcmp(item->d_name, scope)) fail("unexpected project");
        found++;
    }
    if (errno || found != !!scope) fail("project view");
    CHECK(closedir(dir));
}

// Keep explicit resolver mappings (including local development services),
// but give the private UTS name its own loopback entry. Omit host comments.
static void hosts(const char *name) {
    char original[256], *line = NULL;
    CHECK(gethostname(original, sizeof original));
    size_t size = 0;
    FILE *in = fopen("/etc/hosts", "r");
    if (!in && errno != ENOENT) fail("read hosts");
    FILE *out = fopen("etc/hosts", "wx");
    if (!out) fail("private hosts");
    CHECK(fprintf(out, "127.0.0.1 localhost\n::1 localhost\n127.0.1.1 %s\n", name));
    while (in && getline(&line, &size, in) >= 0) {
        line[strcspn(line, "#")] = 0;
        char *save, *ip = strtok_r(line, " \t\r\n", &save);
        if (!ip) continue;
        int started = 0;
        for (char *alias; (alias = strtok_r(NULL, " \t\r\n", &save));) {
            if (!strcasecmp(alias, original) || !strcasecmp(alias, name) || !strcasecmp(alias, "localhost")) continue;
            if (!started++) CHECK(fputs(ip, out));
            CHECK(fprintf(out, " %s", alias));
        }
        if (started) CHECK(fputc('\n', out));
    }
    if (in && (!feof(in) || fclose(in))) fail("hosts");
    free(line);
    CHECK(fclose(out));
}

// Use a private tmpfs as a new root. Never recursively bind the host root,
// the daemon's HOME, or its sockets. No mount points are created on the host.
static void filesystem(const char *program, const char *config, const char *scope,
                       const char *id, const char *catalog, int nightly) {
    char src[PATH_MAX], dest[128], text[256];
    // Pin the inherited working directory before /mnt is covered by the private root.
    // This also works for a project on a volume mounted beneath /mnt.
    int task = -1;
    if (nightly) CHECK(task = open(".", O_PATH | O_DIRECTORY | O_CLOEXEC));
    struct stat staging;
    if (lstat("/mnt", &staging) || !S_ISDIR(staging.st_mode)) fail("staging");
    CHECK(mount("tmpfs", "/mnt", "tmpfs", SAFE, "size=16m,mode=0700"));
    CHECK(chdir("/mnt"));
    const char *dirs[] = {"/usr", "/bin", "/lib", "/lib64"};
    for (size_t i = 0; i < sizeof dirs / sizeof *dirs; ++i) {
        if (i == 3 && access(dirs[i], F_OK)) continue;
        directory(dirs[i]+1);
        bind_path(dirs[i], dirs[i]+1, SAFE | MS_RDONLY);
    }
    bind_file(program, "claude", SAFE | MS_RDONLY);
    directory("dev");
    const char *devices[] = {"/dev/null", "/dev/zero", "/dev/urandom", "/dev/random"};
    for (size_t i = 0; i < sizeof devices / sizeof *devices; ++i)
        bind_file(devices[i], devices[i]+1, MS_NOEXEC);
    CHECK(symlink("/proc/self/fd", "dev/fd"));
    directory("etc");
    directory("etc/ssl");
    directory("etc/ssl/certs");
    bind_path("/etc/ssl/certs", "etc/ssl/certs", DATA | MS_RDONLY);
    const char *etc[] = {"/etc/resolv.conf", "/etc/nsswitch.conf",
        "/etc/localtime", "/etc/os-release", "/etc/ld.so.cache", "/etc/ssl/openssl.cnf"};
    for (size_t i = 0; i < sizeof etc / sizeof *etc; ++i)
        if (!access(etc[i], R_OK)) bind_file(etc[i], etc[i]+1, DATA | MS_RDONLY);
    if (!access("/etc/claude-code", F_OK)) {
        directory("etc/claude-code");
        bind_path("/etc/claude-code", "etc/claude-code", DATA | MS_RDONLY);
    }
    snprintf(text, sizeof text, "claude:x:%u:%u::/home/claude:/bin/bash\n", getuid(), getgid());
    create("etc/passwd", text);
    snprintf(text, sizeof text, "claude:x:%u:\n", getgid());
    create("etc/group", text);
    snprintf(text, sizeof text, "cc-%.12s", id+32);
    hosts(text);
    CHECK(setdomainname("", 0));
    CHECK(sethostname(text, strlen(text)));
    strcat(text, "\n");
    create("etc/hostname", text);
    snprintf(text, sizeof text, "%.32s\n", id);
    create("etc/machine-id", text);
    directory("var"); directory("var/lib"); directory("var/lib/dbus");
    CHECK(symlink("/etc/machine-id", "var/lib/dbus/machine-id"));

    directory("home"); directory("home/claude");
    CHECK(mount("tmpfs", "home/claude", "tmpfs", DATA, "size=64m,mode=0700"));
    directory(ACCOUNT);
    bind_path(config, ACCOUNT, DATA);
    private_state(ACCOUNT "/sessions");
    private_state(ACCOUNT "/backups");
    private_state(PROJECTS);
    if (scope) {
        if (snprintf(src, sizeof src, "%s/projects/%s", config, scope) >= PATH_MAX) fail("path length");
        path(src, 1);
        snprintf(dest, sizeof dest, PROJECTS "/%s", scope);
        directory(dest);
        bind_path(src, dest, DATA);
    }
    directory("tmp");
    CHECK(mount("tmpfs", "tmp", "tmpfs", SAFE, "size=256m,mode=0700"));
    directory("work");
    CHECK(mount("tmpfs", "work", "tmpfs", DATA, "size=32m,mode=0700"));
    if (scope) {
        // Preserve the suffix used by the worker's ACP path translator.
        directory("work/.cli-remote");
        directory("work/.cli-remote/ws");
        directory("work/.cli-remote/ws/cc");
        snprintf(dest, sizeof dest, "work/.cli-remote/ws/cc/%s", scope);
        directory(dest);
        if (nightly) {
            snprintf(src, sizeof src, "/proc/self/fd/%d", task);
            bind_path(src, dest, DATA);
            CHECK(close(task));
        }
    }
    if (catalog) {
        directory("work/.claude");
        bind_file(catalog, "work/.claude/settings.json", DATA | MS_RDONLY);
    }
    directory("proc");
    CHECK(mount(NULL, "/mnt", NULL, MS_REMOUNT | DATA | MS_RDONLY, NULL));
}

int main(int argc, char **argv) {
    const uid_t uid = getuid();
    const gid_t gid = getgid();
    const char *program = getenv("CLI_REMOTE_CC_PROGRAM"), *config = getenv("CLAUDE_CONFIG_DIR");
    const char *id = getenv("CLI_REMOTE_CC_ID"), *scope = getenv("CLAUDE_CODE_PROJECT_DIR_NAME");
    int check = argc == 2 && !strcmp(argv[1], "--cli-remote-check");
    ino_t before[SPACES];
    if (check) for (size_t i = 0; i < SPACES; ++i) before[i] = ns_inode(spaces[i]);
    if (!uid || uid != geteuid() || gid != getegid() || !digest(id) || (scope && !digest(scope)))
        fail("identity");
    path(program, 0); path(config, 1);
    char *catalog = NULL;
    if (getenv("CLI_REMOTE_CC_CATALOG")) {
        catalog = realpath(".claude/settings.json", NULL);
        path(catalog, 0);
    }
    int nightly = getenv("CLI_REMOTE_CC_NIGHTLY") != NULL;
    if (nightly) {
        struct stat cwd;
        if (!scope || catalog || argc < 3 || strcmp(argv[1], "--cli-remote-nightly") ||
            stat(".", &cwd) || cwd.st_uid != uid || (cwd.st_mode & S_IWOTH)) fail("nightly directory");
        ++argv;
        --argc;
        CHECK(unsetenv("CLI_REMOTE_CC_NIGHTLY"));
    }
    umask(077);
    CHECK(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0));
    // Keep the writer lock (fd 9) in the waiting parent. Nothing except
    // stdio crosses into Claude, including descriptors from SSH maintenance.
    CHECK(close_range(3, 8, 0));
    CHECK(close_range(10, UINT_MAX, 0));
    enter(uid, gid);
    filesystem(program, config, scope, id, catalog, nightly);
    int parent = syscall(SYS_pidfd_open, getpid(), 0);
    CHECK(parent);
    pid_t child = fork();
    CHECK(child);
    if (child) {
        int status;
        while (waitpid(child, &status, 0) < 0) if (errno != EINTR) fail("wait");
        return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
    }
    // PID 1 and all its descendants must die even if the supervisor is
    // killed during startup. getppid() alone is zero across this boundary.
    CHECK(prctl(PR_SET_PDEATHSIG, SIGKILL));
    struct pollfd observer = { .fd = parent, .events = POLLIN };
    if (poll(&observer, 1, 0) != 0) fail("parent exited");
    CHECK(close_range(3, UINT_MAX, 0));
    CHECK(mount("proc", "proc", "proc", DATA, NULL));
    CHECK(chroot("."));
    CHECK(chdir("/work"));
    if (scope) {
        CHECK(chdir(".cli-remote/ws/cc"));
        CHECK(chdir(scope));
    }
    if (check) {
        if (getpid() != 1 || getuid() != uid || getgid() != gid) fail("process isolation");
        verify_view(id, before, scope);
        puts("cli-remote-linux-v2");
        return 0;
    }
    CHECK(setenv("HOME", "/home/claude", 1));
    CHECK(setenv("CLAUDE_CONFIG_DIR", "/" ACCOUNT, 1));
    CHECK(setenv("TMPDIR", "/tmp", 1));
    CHECK(setenv("USER", "claude", 1));
    CHECK(setenv("LOGNAME", "claude", 1));
    CHECK(unsetenv("CLI_REMOTE_CC_PROGRAM"));
    CHECK(unsetenv("CLI_REMOTE_CC_ID"));
    CHECK(unsetenv("CLI_REMOTE_CC_CATALOG"));
    // exec as a mapped non-root UID clears the namespace capabilities.
    if (!argc) fail("arguments");
    argv[0] = "/claude";
    execv(argv[0], argv);
    fail("exec");
}
