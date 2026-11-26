#include <setjmp.h>
#include "syscall.h"

_Noreturn void longjmp(jmp_buf env, int val)
{
	__syscall(SYS_wasm_longjmp, env, val ? val : 1);
	__builtin_unreachable();
}

_Noreturn void _longjmp(jmp_buf env, int val)
{
	longjmp(env, val);
}
