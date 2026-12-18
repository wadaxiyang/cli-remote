#!/bin/bash
# Ubuntu 24.04 diagnostic only. Run as the ordinary center user.
# No arguments performs an unprivileged baseline. --temporary-profile asks
# sudo to stage a fixed probe and briefly load an exact-path AppArmor rule.
# --temporary-views additionally checks two private, synthetic views.
set -euo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
if (( EUID == 0 || $# > 1 )) || [[ $# == 1 && $1 != --temporary-profile && $1 != --temporary-views ]]; then
  echo "Run as the center user: bash $0 [--temporary-profile|--temporary-views]" >&2
  exit 2
fi

scratch=$(mktemp -d)
stage=
loaded=0
profile() {
  local path=${stage:-/usr/local/sbin/cli-remote-ns.syntax}
  printf 'abi <abi/4.0>,\nprofile %s %s/probe flags=(unconfined) {\n  userns,\n}\n' "${path##*/}" "$path"
}
cleanup() {
  local failed=0
  if (( loaded )); then
    profile | sudo /usr/sbin/apparmor_parser -K -R || failed=1
  fi
  if [[ -n $stage ]]; then
    sudo /usr/bin/rm -f -- "$stage/probe" || failed=1
    sudo /usr/bin/rmdir -- "$stage" || failed=1
  fi
  rm -f -- "$scratch/probe"
  rmdir -- "$scratch"
  if (( failed )); then
    echo "Check cleanup of $stage and profile ${stage##*/}" >&2
    exit 1
  fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

views=0
if [[ ${1:-} == --temporary-views ]]; then views=1; fi
gcc -DTEST_VIEWS="$views" -static -Wall -Wextra -Werror -O2 -x c -o "$scratch/probe" - <<'C'
#define _GNU_SOURCE
#include <fcntl.h>
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/wait.h>
#include <unistd.h>

static void put(const char *path, const char *text) {
    int fd = open(path, O_WRONLY | O_CLOEXEC);
    if (fd < 0 || write(fd, text, strlen(text)) != (ssize_t)strlen(text) || close(fd)) {
        perror(path);
        exit(1);
    }
}

static void enter(void) {
    uid_t uid = getuid();
    gid_t gid = getgid();
    char line[64];
    if (!uid || uid != geteuid() || gid != getegid()) exit(2);
    if (unshare(CLONE_NEWUSER)) { perror("user namespace"); exit(1); }
    snprintf(line, sizeof line, "%u %u 1\n", uid, uid);
    put("/proc/self/uid_map", line);
    put("/proc/self/setgroups", "deny");
    snprintf(line, sizeof line, "%u %u 1\n", gid, gid);
    put("/proc/self/gid_map", line);
    if (unshare(CLONE_NEWNS | CLONE_NEWUTS)) { perror("mount/UTS namespaces"); exit(1); }
    if (mount(NULL, "/", NULL, MS_PRIVATE | MS_REC, NULL)) { perror("private mounts"); exit(1); }
}

#if TEST_VIEWS
static void check(int ok, const char *step) {
    if (!ok) { fprintf(stderr, "FAIL: %s\n", step); exit(1); }
}

static void view(int index, int ready, int go) {
    const char *label = index ? "lab-b" : "lab-a";
    char sample[34], buf[128];
    snprintf(sample, sizeof sample, "%032x\n", index + 1);
    enter();
    check(!sethostname(label, strlen(label)), "private hostname");
    const unsigned long flags = MS_NOSUID | MS_NODEV | MS_NOEXEC;
    check(!mount("tmpfs", "/tmp", "tmpfs", flags, "size=1m,mode=0700"), "private tmpfs");
    int fd = open("/tmp/sample", O_WRONLY | O_CREAT | O_EXCL, 0600);
    check(fd >= 0 && write(fd, sample, 33) == 33 && !close(fd), "synthetic file");
    // The target is never opened for writing. Only the private tmpfs is written.
    check(!mount("/tmp/sample", "/etc/machine-id", NULL, MS_BIND, NULL), "bind sample");
    check(!mount(NULL, "/etc/machine-id", NULL, MS_BIND | MS_REMOUNT | MS_RDONLY | flags, NULL),
          "read-only bind");
    check(write(ready, "1", 1) == 1 && !close(ready) && read(go, buf, 1) == 1, "sync");
    check(!gethostname(buf, sizeof buf) && !strcmp(buf, label), "hostname");
    struct statvfs mount_info;
    fd = open("/etc/machine-id", O_RDONLY);
    check(fd >= 0 && !fstatvfs(fd, &mount_info) && (mount_info.f_flag & ST_RDONLY) &&
          read(fd, buf, sizeof buf) == 33 && !memcmp(buf, sample, 33), "private file");
    _exit(0);
}
#endif

int main(void) {
#if TEST_VIEWS
    int ready[2], go[2], status;
    char before[128], after[128], byte;
    struct stat orig, now;
    alarm(20);
    check(!gethostname(before, sizeof before) && !lstat("/etc/machine-id", &orig) &&
          S_ISREG(orig.st_mode), "parent view");
    check(!pipe(ready) && !pipe(go), "pipes");
    for (int i = 0; i < 2; i++) {
        pid_t pid = fork();
        check(pid >= 0, "fork");
        if (!pid) {
            close(ready[0]); close(go[1]);
            view(i, ready[1], go[0]);
        }
    }
    close(ready[1]); close(go[0]);
    for (int i = 0; i < 2; i++) check(read(ready[0], &byte, 1) == 1, "child readiness");
    check(!gethostname(after, sizeof after) && !strcmp(before, after) &&
          !lstat("/etc/machine-id", &now) && orig.st_dev == now.st_dev && orig.st_ino == now.st_ino,
          "unchanged parent");
    check(write(go[1], "11", 2) == 2, "release");
    for (int i = 0; i < 2; i++) check(wait(&status) > 0 && WIFEXITED(status) &&
                                       !WEXITSTATUS(status), "child result");
    puts("PASS: two concurrent private hostnames and read-only file views, parent unchanged");
#else
    enter();
    puts("PASS: own UID/GID mapped, private mount and UTS namespaces");
#endif
    return 0;
}
C

if (( $# == 0 )); then
  profile | apparmor_parser -Q -K
  "$scratch/probe"
else
  stage=$(sudo /usr/bin/mktemp -d /usr/local/sbin/cli-remote-ns.XXXXXXXX)
  printf 'Temporary probe directory: %s\n' "$stage"
  sudo /usr/bin/install -o root -g "$(id -g)" -m 0750 "$scratch/probe" "$stage/probe"
  sudo /usr/bin/chmod 0711 "$stage"
  profile | sudo /usr/sbin/apparmor_parser -K -a
  loaded=1
  "$stage/probe"
fi
