/* wasm32 "linux" ABI: every system call is a call to the imported
 * function env.__syscall, implemented by the JavaScript kernel.
 * Numbers follow the asm-generic 32-bit (time64-only) table. */

#define __SYSCALL_LL_E(x) \
((union { long long ll; long l[2]; }){ .ll = x }).l[0], \
((union { long long ll; long l[2]; }){ .ll = x }).l[1]
#define __SYSCALL_LL_O(x) __SYSCALL_LL_E((x))

__attribute__((__import_module__("env"), __import_name__("__syscall")))
long __wasm_syscall(long, long, long, long, long, long, long);

static inline long __syscall0(long n)
{ return __wasm_syscall(n, 0, 0, 0, 0, 0, 0); }
static inline long __syscall1(long n, long a)
{ return __wasm_syscall(n, a, 0, 0, 0, 0, 0); }
static inline long __syscall2(long n, long a, long b)
{ return __wasm_syscall(n, a, b, 0, 0, 0, 0); }
static inline long __syscall3(long n, long a, long b, long c)
{ return __wasm_syscall(n, a, b, c, 0, 0, 0); }
static inline long __syscall4(long n, long a, long b, long c, long d)
{ return __wasm_syscall(n, a, b, c, d, 0, 0); }
static inline long __syscall5(long n, long a, long b, long c, long d, long e)
{ return __wasm_syscall(n, a, b, c, d, e, 0); }
static inline long __syscall6(long n, long a, long b, long c, long d, long e, long f)
{ return __wasm_syscall(n, a, b, c, d, e, f); }

#define IPC_64 0
