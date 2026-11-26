/* sigsetjmp: the jmp_buf layout (see <setjmp.h>) is
 *   __jb      : __jmp_buf (kernel snapshot id lives in __jb[0])
 *   __fl      : nonzero if the signal mask was saved
 *   __ss      : saved signal mask
 * After the second return, restore the mask if it was saved. */
#include <setjmp.h>
#include <signal.h>
#include "syscall.h"

int sigsetjmp(sigjmp_buf buf, int save)
{
	buf->__fl = save;
	if (save)
		__syscall(SYS_rt_sigprocmask, SIG_SETMASK, 0, buf->__ss, _NSIG/8);
	int r = __syscall(SYS_wasm_setjmp, buf);
	if (r && save)
		__syscall(SYS_rt_sigprocmask, SIG_SETMASK, buf->__ss, 0, _NSIG/8);
	return r;
}
