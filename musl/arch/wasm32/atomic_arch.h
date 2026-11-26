/* Processes are single threaded and never preempted inside user code,
 * so plain memory operations are atomic. */

#define a_cas a_cas
static inline int a_cas(volatile int *p, int t, int s)
{
	int old = *p;
	if (old == t) *p = s;
	return old;
}

#define a_barrier a_barrier
static inline void a_barrier(void) { }

#define a_spin a_spin
static inline void a_spin(void) { }

/* Writing to address 0 does not fault in wasm. */
#define a_crash a_crash
static inline void a_crash(void) { __builtin_trap(); }
