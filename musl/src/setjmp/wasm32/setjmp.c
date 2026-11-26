/* setjmp/longjmp are implemented by the kernel with Asyncify:
 * setjmp unwinds the wasm call stack, the kernel snapshots it (keyed
 * by an id it stores in the jmp_buf), and rewinds it returning 0;
 * longjmp unwinds, restores that snapshot plus the shadow stack
 * pointer, and rewinds so that setjmp returns again with val. */
#include <setjmp.h>
#include "syscall.h"

int setjmp(jmp_buf env)
{
	return __syscall(SYS_wasm_setjmp, env);
}

int _setjmp(jmp_buf env)
{
	return __syscall(SYS_wasm_setjmp, env);
}

int __setjmp(jmp_buf env)
{
	return __syscall(SYS_wasm_setjmp, env);
}
