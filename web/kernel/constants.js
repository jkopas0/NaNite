// ABI constants for the wasm32 "linux" target (asm-generic 32-bit, time64).
// Values match musl's generated headers in the sysroot.

export const E = {
  EPERM: 1, ENOENT: 2, ESRCH: 3, EINTR: 4, EIO: 5, ENXIO: 6, E2BIG: 7,
  ENOEXEC: 8, EBADF: 9, ECHILD: 10, EAGAIN: 11, ENOMEM: 12, EACCES: 13,
  EFAULT: 14, ENOTBLK: 15, EBUSY: 16, EEXIST: 17, EXDEV: 18, ENODEV: 19,
  ENOTDIR: 20, EISDIR: 21, EINVAL: 22, ENFILE: 23, EMFILE: 24, ENOTTY: 25,
  ETXTBSY: 26, EFBIG: 27, ENOSPC: 28, ESPIPE: 29, EROFS: 30, EMLINK: 31,
  EPIPE: 32, EDOM: 33, ERANGE: 34, EDEADLK: 35, ENAMETOOLONG: 36,
  ENOLCK: 37, ENOSYS: 38, ENOTEMPTY: 39, ELOOP: 40, ENODATA: 61,
  ENONET: 64, EPROTO: 71,
  ENOTSOCK: 88, EDESTADDRREQ: 89, EMSGSIZE: 90, EPROTOTYPE: 91, ENOPROTOOPT: 92,
  EPROTONOSUPPORT: 93, ESOCKTNOSUPPORT: 94, EOPNOTSUPP: 95,
  EAFNOSUPPORT: 97, EADDRINUSE: 98, EADDRNOTAVAIL: 99, ENETDOWN: 100,
  ENETUNREACH: 101, ENETRESET: 102, ECONNABORTED: 103, ECONNRESET: 104, ENOBUFS: 105,
  EISCONN: 106, ENOTCONN: 107,
  ETIMEDOUT: 110, ECONNREFUSED: 111, EHOSTDOWN: 112, EHOSTUNREACH: 113,
  EALREADY: 114, EINPROGRESS: 115,
};

export const SYS = {
  getcwd: 17, eventfd2: 19, epoll_create1: 20, epoll_ctl: 21, epoll_pwait: 22,
  dup: 23, dup3: 24, fcntl64: 25, inotify_init1: 26, ioctl: 29, flock: 32,
  mknodat: 33, mkdirat: 34, unlinkat: 35, symlinkat: 36, linkat: 37,
  umount2: 39, mount: 40, pivot_root: 41, statfs64: 43, fstatfs64: 44,
  truncate64: 45, ftruncate64: 46, fallocate: 47, faccessat: 48, chdir: 49,
  fchdir: 50, chroot: 51, fchmod: 52, fchmodat: 53, fchownat: 54, fchown: 55,
  openat: 56, close: 57, vhangup: 58, pipe2: 59, getdents64: 61, _llseek: 62,
  read: 63, write: 64, readv: 65, writev: 66, pread64: 67, pwrite64: 68,
  preadv: 69, pwritev: 70, sendfile64: 71, readlinkat: 78, sync: 81,
  fsync: 82, fdatasync: 83, sync_file_range: 84, acct: 89, capget: 90,
  capset: 91, personality: 92, exit: 93, exit_group: 94, waitid: 95,
  set_tid_address: 96, unshare: 97, set_robust_list: 99, get_robust_list: 100,
  getitimer: 102, setitimer: 103, init_module: 105, delete_module: 106,
  syslog: 116, sched_setparam: 118, sched_setscheduler: 119,
  sched_getscheduler: 120, sched_getparam: 121, sched_setaffinity: 122,
  sched_getaffinity: 123, sched_yield: 124, sched_get_priority_max: 125,
  sched_get_priority_min: 126, kill: 129, tkill: 130, tgkill: 131,
  sigaltstack: 132, rt_sigsuspend: 133, rt_sigaction: 134,
  rt_sigprocmask: 135, rt_sigpending: 136, rt_sigqueueinfo: 138,
  rt_sigreturn: 139, setpriority: 140, getpriority: 141, reboot: 142,
  setregid: 143, setgid: 144, setreuid: 145, setuid: 146, setresuid: 147,
  getresuid: 148, setresgid: 149, getresgid: 150, setfsuid: 151,
  setfsgid: 152, times: 153, setpgid: 154, getpgid: 155, getsid: 156,
  setsid: 157, getgroups: 158, setgroups: 159, uname: 160, sethostname: 161,
  setdomainname: 162, getrusage: 165, umask: 166, prctl: 167, getcpu: 168,
  settimeofday: 170, getpid: 172, getppid: 173, getuid: 174, geteuid: 175,
  getgid: 176, getegid: 177, gettid: 178, sysinfo: 179, msgget: 186,
  semget: 190, shmget: 194, socket: 198, socketpair: 199, bind: 200,
  listen: 201, accept: 202, connect: 203, getsockname: 204, getpeername: 205,
  sendto: 206, recvfrom: 207, setsockopt: 208, getsockopt: 209, shutdown: 210,
  sendmsg: 211, recvmsg: 212, readahead: 213, brk: 214, munmap: 215,
  mremap: 216, clone: 220, execve: 221, mmap2: 222, fadvise64_64: 223,
  swapon: 224, swapoff: 225, mprotect: 226, msync: 227, mlock: 228,
  munlock: 229, mlockall: 230, munlockall: 231, mincore: 232, madvise: 233,
  accept4: 242, prlimit64: 261, syncfs: 267, setns: 268, renameat2: 276,
  getrandom: 278, memfd_create: 279, execveat: 281, membarrier: 283,
  copy_file_range: 285, statx: 291, clock_gettime64: 403,
  clock_settime64: 404, clock_adjtime64: 405, clock_getres_time64: 406,
  clock_nanosleep_time64: 407, timer_gettime64: 408, timer_settime64: 409,
  timerfd_gettime64: 410, timerfd_settime64: 411, utimensat_time64: 412,
  pselect6_time64: 413, ppoll_time64: 414, rt_sigtimedwait_time64: 421,
  futex_time64: 422, sched_rr_get_interval_time64: 423, pidfd_open: 434,
  clone3: 435, faccessat2: 439, fchmodat2: 452,
  // wasm32-only entry points
  wasm_startup_size: 1000, wasm_startup_fill: 1001,
  wasm_setjmp: 1002, wasm_longjmp: 1003,
};

export const O = {
  RDONLY: 0, WRONLY: 1, RDWR: 2, ACCMODE: 3, CREAT: 0o100, EXCL: 0o200,
  NOCTTY: 0o400, TRUNC: 0o1000, APPEND: 0o2000, NONBLOCK: 0o4000,
  DSYNC: 0o10000, ASYNC: 0o20000, DIRECT: 0o40000, LARGEFILE: 0o100000,
  DIRECTORY: 0o200000, NOFOLLOW: 0o400000, NOATIME: 0o1000000,
  CLOEXEC: 0o2000000, PATH: 0o10000000, TMPFILE: 0o20200000,
};

export const AT = {
  FDCWD: -100, SYMLINK_NOFOLLOW: 0x100, REMOVEDIR: 0x200, EACCESS: 0x200,
  SYMLINK_FOLLOW: 0x400, EMPTY_PATH: 0x1000,
};

export const S = {
  IFMT: 0o170000, IFSOCK: 0o140000, IFLNK: 0o120000, IFREG: 0o100000,
  IFBLK: 0o060000, IFDIR: 0o040000, IFCHR: 0o020000, IFIFO: 0o010000,
  ISUID: 0o4000, ISGID: 0o2000, ISVTX: 0o1000,
};

export const DT = { UNKNOWN: 0, FIFO: 1, CHR: 2, DIR: 4, BLK: 6, REG: 8, LNK: 10, SOCK: 12 };

export const SIG = {
  HUP: 1, INT: 2, QUIT: 3, ILL: 4, TRAP: 5, ABRT: 6, BUS: 7, FPE: 8,
  KILL: 9, USR1: 10, SEGV: 11, USR2: 12, PIPE: 13, ALRM: 14, TERM: 15,
  STKFLT: 16, CHLD: 17, CONT: 18, STOP: 19, TSTP: 20, TTIN: 21, TTOU: 22,
  URG: 23, XCPU: 24, XFSZ: 25, VTALRM: 26, PROF: 27, WINCH: 28, IO: 29,
  PWR: 30, SYS: 31,
};
export const NSIG = 65;
export const SIG_DFL = 0, SIG_IGN = 1;
export const SA = {
  NOCLDSTOP: 1, NOCLDWAIT: 2, SIGINFO: 4, ONSTACK: 0x08000000,
  RESTART: 0x10000000, NODEFER: 0x40000000, RESETHAND: 0x80000000,
};
export const CLD = { EXITED: 1, KILLED: 2, DUMPED: 3, TRAPPED: 4, STOPPED: 5, CONTINUED: 6 };
export const W = { NOHANG: 1, UNTRACED: 2, EXITED: 4, CONTINUED: 8, NOWAIT: 0x1000000 };

export const TC = {
  TCGETS: 0x5401, TCSETS: 0x5402, TCSETSW: 0x5403, TCSETSF: 0x5404,
  TCGETA: 0x5405, TCSETA: 0x5406, TCSETAW: 0x5407, TCSETAF: 0x5408,
  TCSBRK: 0x5409, TCXONC: 0x540A, TCFLSH: 0x540B, TIOCEXCL: 0x540C,
  TIOCNXCL: 0x540D, TIOCSCTTY: 0x540E, TIOCGPGRP: 0x540F, TIOCSPGRP: 0x5410,
  TIOCOUTQ: 0x5411, TIOCSTI: 0x5412, TIOCGWINSZ: 0x5413, TIOCSWINSZ: 0x5414,
  TIOCMGET: 0x5415, FIONREAD: 0x541B, TIOCLINUX: 0x541C, TIOCCONS: 0x541D,
  FIONBIO: 0x5421, TIOCNOTTY: 0x5422, TIOCGETD: 0x5424, TCSBRKP: 0x5425,
  TIOCGSID: 0x5429, TIOCGPTN: 0x80045430, TIOCSPTLCK: 0x40045431,
  FIONCLEX: 0x5450, FIOCLEX: 0x5451, FIOASYNC: 0x5452,
  // console / VT ioctls
  KDGKBTYPE: 0x4B33, KDGETMODE: 0x4B3B, KDSETMODE: 0x4B3A, KDGKBMODE: 0x4B44,
  KDSKBMODE: 0x4B45, KDGKBENT: 0x4B46, KDSKBENT: 0x4B47, KDGKBLED: 0x4B64,
  KDSKBLED: 0x4B65, KDGETLED: 0x4B31, KDSETLED: 0x4B32, KDFONTOP: 0x4B72,
  GIO_FONT: 0x4B60, PIO_FONT: 0x4B61, GIO_UNIMAP: 0x4B66,
  VT_OPENQRY: 0x5600, VT_GETMODE: 0x5601, VT_SETMODE: 0x5602,
  VT_GETSTATE: 0x5603, VT_RELDISP: 0x5605, VT_ACTIVATE: 0x5606,
  VT_WAITACTIVE: 0x5607, VT_DISALLOCATE: 0x5608,
};

export const TERMIOS = {
  // c_iflag
  IGNBRK: 0o1, BRKINT: 0o2, IGNPAR: 0o4, ISTRIP: 0o40, INLCR: 0o100,
  IGNCR: 0o200, ICRNL: 0o400, IUCLC: 0o1000, IXON: 0o2000, IXANY: 0o4000,
  IXOFF: 0o10000, IMAXBEL: 0o20000, IUTF8: 0o40000,
  // c_oflag
  OPOST: 0o1, OLCUC: 0o2, ONLCR: 0o4, OCRNL: 0o10, ONOCR: 0o20, ONLRET: 0o40,
  // c_cflag
  B38400: 0o17, CS8: 0o60, CREAD: 0o200, HUPCL: 0o2000, CLOCAL: 0o4000,
  // c_lflag
  ISIG: 0o1, ICANON: 0o2, ECHO: 0o10, ECHOE: 0o20, ECHOK: 0o40,
  ECHONL: 0o100, NOFLSH: 0o200, TOSTOP: 0o400, ECHOCTL: 0o1000,
  ECHOPRT: 0o2000, ECHOKE: 0o4000, IEXTEN: 0o100000,
  // c_cc indexes
  VINTR: 0, VQUIT: 1, VERASE: 2, VKILL: 3, VEOF: 4, VTIME: 5, VMIN: 6,
  VSWTC: 7, VSTART: 8, VSTOP: 9, VSUSP: 10, VEOL: 11, VREPRINT: 12,
  VDISCARD: 13, VWERASE: 14, VLNEXT: 15, VEOL2: 16, NCCS: 32,
};

export const MAP = { SHARED: 1, PRIVATE: 2, FIXED: 0x10, ANON: 0x20 };
export const POLL = { IN: 1, PRI: 2, OUT: 4, ERR: 8, HUP: 0x10, NVAL: 0x20, RDNORM: 0x40, WRNORM: 0x100 };
export const CLONE = { VM: 0x100, FS: 0x200, FILES: 0x400, SIGHAND: 0x800, VFORK: 0x4000, THREAD: 0x10000 };
export const PAGE = 4096;
