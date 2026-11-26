/* No hardware thread pointer: keep it in an ordinary global that
 * __set_thread_area writes. Linear memory (and thus this global) is
 * copied on fork, which matches per-process semantics. */
extern __attribute__((__visibility__("hidden"))) uintptr_t __wasm_tp;

static inline uintptr_t __get_tp(void)
{
	return __wasm_tp;
}

#define TLS_ABOVE_TP
#define GAP_ABOVE_TP 0

#define DTP_OFFSET 0

#define MC_PC __gregs[0]
