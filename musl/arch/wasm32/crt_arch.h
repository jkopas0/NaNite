/* Entry point. The kernel cannot place argv/envp/auxv on a native
 * stack, so _start asks for the size of the startup block, reserves
 * it on the shadow stack, and has the kernel fill it in with the
 * usual Linux layout: argc, argv[], NULL, envp[], NULL, auxv[]. */

__attribute__((__import_module__("env"), __import_name__("__syscall")))
long __wasm_syscall(long, long, long, long, long, long, long);

__attribute__((__visibility__("hidden"))) void _start_c(long *p);

/* clang emits main(argc, argv) as __main_argc_argv and main(void) as
 * __original_main; dispatch to whichever the program defines. */
__attribute__((__weak__)) int __main_argc_argv(int, char **);
__attribute__((__weak__)) int __original_main(void);
static int __wasm_main(int argc, char **argv, char **envp)
{
	if (__main_argc_argv) return __main_argc_argv(argc, argv);
	return __original_main();
}
#define main __wasm_main

__attribute__((__export_name__("_start")))
void _start(void)
{
	long n = __wasm_syscall(1000, 0, 0, 0, 0, 0, 0);
	long *p = __builtin_alloca(n);
	__wasm_syscall(1001, (long)p, n, 0, 0, 0, 0);
	_start_c(p);
}
