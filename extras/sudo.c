/*
 * sudo for the wasm Tiny Core: a compact reimplementation of the parts of
 * sudo 1.7.8p1 that Tiny Core uses. It reads /etc/sudoers (user and %group
 * entries, optional (runas) and NOPASSWD:, command "ALL"), authenticates
 * against /etc/shadow when required, resets the environment like sudo's
 * env_reset, and execs the command in place (as sudo 1.7 does).
 */
#define _GNU_SOURCE
#include <ctype.h>
#include <crypt.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <pwd.h>
#include <shadow.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <termios.h>
#include <unistd.h>

#define VERSION "1.7.8p1"

static const char *usage_text =
	"usage: sudo -h | -K | -k | -L | -V\n"
	"usage: sudo -v [-AknS] [-g groupname|#gid] [-p prompt] [-u user name|#uid]\n"
	"usage: sudo -l[l] [-AknS] [-g groupname|#gid] [-p prompt] [-U user name] [-u\n"
	"            user name|#uid] [-g groupname|#gid] [command]\n"
	"usage: sudo [-AbEHknPS] [-C fd] [-g groupname|#gid] [-p prompt] [-u user\n"
	"            name|#uid] [-g groupname|#gid] [VAR=value] [-i|-s] [<command>]\n"
	"usage: sudo -e [-AknS] [-C fd] [-g groupname|#gid] [-p prompt] [-u user\n"
	"            name|#uid] file ...\n";

static void usage(int code) { fputs(usage_text, stderr); exit(code); }

struct rule { int allowed; int nopasswd; char runas[64]; };

static int user_in_group(struct passwd *pw, const char *gname)
{
	struct group *g = getgrnam(gname);
	if (!g) return 0;
	if (pw->pw_gid == g->gr_gid) return 1;
	for (char **m = g->gr_mem; m && *m; m++) if (!strcmp(*m, pw->pw_name)) return 1;
	return 0;
}

/* Find the last matching rule for the user (sudoers: last match wins). */
static struct rule check_sudoers(struct passwd *pw)
{
	struct rule r = { 0, 0, "root" };
	FILE *f = fopen("/etc/sudoers", "r");
	if (!f) {
		fprintf(stderr, "sudo: unable to open /etc/sudoers: %s\n", strerror(errno));
		exit(1);
	}
	char line[1024];
	while (fgets(line, sizeof(line), f)) {
		char *s = line;
		while (isspace((unsigned char)*s)) s++;
		if (*s == '#' || !*s) continue;
		if (!strncmp(s, "Defaults", 8)) continue;
		char who[128], rest[896];
		if (sscanf(s, "%127s %895[^\n]", who, rest) != 2) continue;
		int match = 0;
		if (who[0] == '%') match = user_in_group(pw, who + 1);
		else match = !strcmp(who, pw->pw_name) || !strcmp(who, "ALL");
		if (!match) continue;
		char *eq = strchr(rest, '=');
		if (!eq) continue;
		char *spec = eq + 1;
		while (isspace((unsigned char)*spec)) spec++;
		struct rule nr = { 0, 0, "root" };
		if (*spec == '(') {
			char *end = strchr(spec, ')');
			if (end) {
				size_t n = end - spec - 1;
				if (n >= sizeof(nr.runas)) n = sizeof(nr.runas) - 1;
				memcpy(nr.runas, spec + 1, n);
				nr.runas[n] = 0;
				spec = end + 1;
				while (isspace((unsigned char)*spec)) spec++;
			}
		}
		if (!strncmp(spec, "NOPASSWD:", 9)) { nr.nopasswd = 1; spec += 9; while (isspace((unsigned char)*spec)) spec++; }
		else if (!strncmp(spec, "PASSWD:", 7)) { spec += 7; while (isspace((unsigned char)*spec)) spec++; }
		if (!strncmp(spec, "ALL", 3)) nr.allowed = 1;
		r = nr;
	}
	fclose(f);
	return r;
}

static int runas_ok(struct rule *r, const char *target)
{
	if (!strcmp(r->runas, "ALL")) return 1;
	return !strcmp(r->runas, target);
}

static int authenticate(struct passwd *pw, const char *prompt, int use_stdin, int noninteractive)
{
	struct spwd *sp = getspnam(pw->pw_name);
	const char *hash = sp ? sp->sp_pwdp : pw->pw_passwd;
	if (noninteractive) { fprintf(stderr, "sudo: sorry, a password is required to run sudo\n"); return 0; }
	int fd = use_stdin ? 0 : open("/dev/tty", O_RDWR);
	if (fd < 0) { fprintf(stderr, "sudo: no tty present and no askpass program specified\n"); return 0; }
	for (int tries = 0; tries < 3; tries++) {
		char pbuf[256];
		const char *pr = prompt ? prompt : "Password:";
		write(use_stdin ? 2 : fd, pr, strlen(pr));
		struct termios t, old;
		int tty = tcgetattr(fd, &old) == 0;
		if (tty) { t = old; t.c_lflag &= ~(ECHO | ECHONL); tcsetattr(fd, TCSAFLUSH, &t); }
		ssize_t n = 0; char c;
		while (n < (ssize_t)sizeof(pbuf) - 1 && read(fd, &c, 1) == 1 && c != '\n' && c != '\r') pbuf[n++] = c;
		pbuf[n] = 0;
		if (tty) tcsetattr(fd, TCSAFLUSH, &old);
		write(use_stdin ? 2 : fd, "\n", 1);
		if (hash && *hash == 0 && n == 0) return 1;
		if (hash && *hash && *hash != '*' && *hash != '!') {
			const char *h = crypt(pbuf, hash);
			if (h && !strcmp(h, hash)) return 1;
		}
		if (tries < 2) fprintf(stderr, "Sorry, try again.\n");
	}
	fprintf(stderr, "sudo: 3 incorrect password attempts\n");
	return 0;
}

static char *find_cmd(const char *cmd, const char *path)
{
	if (strchr(cmd, '/')) return access(cmd, X_OK) == 0 ? strdup(cmd) : NULL;
	char *p = strdup(path ? path : "/bin:/usr/bin");
	for (char *dir = strtok(p, ":"); dir; dir = strtok(NULL, ":")) {
		char buf[4096];
		snprintf(buf, sizeof(buf), "%s/%s", *dir ? dir : ".", cmd);
		struct stat st;
		if (stat(buf, &st) == 0 && S_ISREG(st.st_mode) && access(buf, X_OK) == 0) { free(p); return strdup(buf); }
	}
	free(p);
	return NULL;
}

static char **envv; static int envc, envcap;
static void env_put(const char *k, const char *v)
{
	size_t kl = strlen(k);
	for (int i = 0; i < envc; i++)
		if (!strncmp(envv[i], k, kl) && envv[i][kl] == '=') { envc--; memmove(envv + i, envv + i + 1, (envc - i) * sizeof(char *)); break; }
	if (envc + 2 > envcap) { envcap = envcap * 2 + 16; envv = realloc(envv, envcap * sizeof(char *)); }
	char *s = malloc(kl + strlen(v) + 2);
	sprintf(s, "%s=%s", k, v);
	envv[envc++] = s;
	envv[envc] = NULL;
}

int main(int argc, char **argv)
{
	const char *target = "root", *group = NULL, *prompt = NULL;
	int shell = 0, login = 0, preserve = 0, sethome = 0, list = 0, validate = 0, kill = 0,
	    noninteractive = 0, use_stdin = 0, background = 0;
	int i;
	if (geteuid() != 0) {
		fprintf(stderr, "sudo: effective uid is not 0, is sudo installed setuid root?\n");
		return 1;
	}
	for (i = 1; i < argc && argv[i][0] == '-'; i++) {
		char *a = argv[i];
		if (!strcmp(a, "--")) { i++; break; }
		for (int j = 1; a[j]; j++) {
			switch (a[j]) {
			case 'u': case 'g': case 'p': case 'U': case 'C': {
				const char *val = a[j + 1] ? a + j + 1 : (i + 1 < argc ? argv[++i] : NULL);
				if (!val) usage(1);
				if (a[j] == 'u') target = val; else if (a[j] == 'g') group = val; else if (a[j] == 'p') prompt = val;
				goto nextarg;
			}
			case 's': shell = 1; break;
			case 'i': login = 1; break;
			case 'E': preserve = 1; break;
			case 'H': sethome = 1; break;
			case 'l': list++; break;
			case 'v': validate = 1; break;
			case 'k': case 'K': kill = 1; break;
			case 'n': noninteractive = 1; break;
			case 'S': use_stdin = 1; break;
			case 'b': background = 1; break;
			case 'A': case 'P': break;
			case 'V':
				printf("Sudo version %s\n", VERSION);
				if (getuid() == 0)
					printf("\nConfigure args: --prefix=/usr --with-editor=/bin/vi --without-pam --without-lecture --disable-root-mailer --without-sendmail\n"
					       "Sudoers policy plugin version %s\nSudoers file grammar version 40\n", VERSION);
				return 0;
			case 'h': printf("sudo - execute a command as another user\n\n"); fputs(usage_text, stdout); return 0;
			case 'L': return 0;
			case 'e': fprintf(stderr, "sudo: sudoedit is not supported\n"); return 1;
			default:
				fprintf(stderr, "sudo: invalid option -- '%c'\n", a[j]);
				usage(1);
			}
		}
	nextarg:;
	}
	(void)group; (void)background;
	uid_t ruid = getuid();
	struct passwd *me = getpwuid(ruid);
	if (!me) { fprintf(stderr, "sudo: unknown uid: %u\n", (unsigned)ruid); return 1; }
	char myname[64], myhome[256], myshell[256];
	snprintf(myname, sizeof(myname), "%s", me->pw_name);
	snprintf(myhome, sizeof(myhome), "%s", me->pw_dir);
	snprintf(myshell, sizeof(myshell), "%s", me->pw_shell);
	gid_t mygid = me->pw_gid;

	if (kill) return 0;
	if (i >= argc && !shell && !login && !list && !validate) usage(1);

	struct rule r = check_sudoers(me);
	char host[65] = "localhost";
	gethostname(host, sizeof(host));
	if (ruid != 0 && !r.allowed) {
		fprintf(stderr, "%s is not in the sudoers file.  This incident will be reported.\n", myname);
		return 1;
	}
	if (list) {
		printf("User %s may run the following commands on this host:\n", myname);
		if (r.allowed) printf("    (%s) %sALL\n", r.runas, r.nopasswd ? "NOPASSWD: " : "");
		return 0;
	}
	struct passwd *tp = target[0] == '#' ? getpwuid(atoi(target + 1)) : getpwnam(target);
	if (!tp) { fprintf(stderr, "sudo: unknown user: %s\n", target); return 1; }
	if (ruid != 0 && !runas_ok(&r, tp->pw_name)) {
		fprintf(stderr, "Sorry, user %s is not allowed to execute '%s' as %s on %s.\n", myname, i < argc ? argv[i] : "", tp->pw_name, host);
		return 1;
	}
	if (ruid != 0 && !r.nopasswd && !authenticate(me, prompt, use_stdin, noninteractive)) return 1;
	if (validate) return 0;

	/* build the command */
	char **cmd;
	int ncmd = argc - i;
	const char *tshell = tp->pw_shell && *tp->pw_shell ? tp->pw_shell : "/bin/sh";
	char cmdline[8192] = "";
	for (int j = i; j < argc; j++) { strncat(cmdline, argv[j], sizeof(cmdline) - strlen(cmdline) - 2); if (j + 1 < argc) strcat(cmdline, " "); }
	char *path_env = getenv("PATH");
	char *resolved = NULL;
	if (shell || login) {
		const char *sh = login ? tshell : (getenv("SHELL") ? getenv("SHELL") : myshell);
		cmd = calloc(5, sizeof(char *));
		char *argv0 = strdup(sh);
		if (login) {
			const char *b = strrchr(sh, '/') ? strrchr(sh, '/') + 1 : sh;
			argv0 = malloc(strlen(b) + 2);
			sprintf(argv0, "-%s", b);
		}
		cmd[0] = argv0;
		if (ncmd > 0) { cmd[1] = "-c"; cmd[2] = cmdline; }
		resolved = strdup(sh);
	} else {
		resolved = find_cmd(argv[i], path_env);
		if (!resolved) { fprintf(stderr, "sudo: %s: command not found\n", argv[i]); return 1; }
		cmd = argv + i;
	}

	/* environment */
	extern char **environ;
	if (preserve) {
		for (char **e = environ; *e; e++) { char *eq = strchr(*e, '='); if (!eq) continue; char k[256]; size_t kl = eq - *e; if (kl >= sizeof(k)) continue; memcpy(k, *e, kl); k[kl] = 0; env_put(k, eq + 1); }
	} else {
		static const char *keep[] = { "TERM", "PATH", "HOME", "DISPLAY", "COLORS", "COLORTERM", "LANG", "LANGUAGE",
			"LC_ALL", "LC_COLLATE", "LC_CTYPE", "LC_MESSAGES", "LC_MONETARY", "LC_NUMERIC", "LC_TIME", "LS_COLORS",
			"TZ", "XAUTHORITY", "XAUTHORIZATION", "PS1", "PS2", "LINES", "COLUMNS", "HOSTNAME", NULL };
		for (int k = 0; keep[k]; k++) { char *v = getenv(keep[k]); if (v) env_put(keep[k], v); }
		env_put("SHELL", tshell);
		env_put("LOGNAME", tp->pw_name);
		env_put("USER", tp->pw_name);
		env_put("USERNAME", tp->pw_name);
		char mail[128]; snprintf(mail, sizeof(mail), "/var/mail/%s", tp->pw_name);
		env_put("MAIL", mail);
	}
	if (sethome || login) env_put("HOME", tp->pw_dir);
	{
		char full[8192];
		snprintf(full, sizeof(full), "%s%s%s", shell || login ? resolved : resolved, ncmd > 1 || (shell && ncmd) ? " " : "", "");
		if (shell || login) snprintf(full, sizeof(full), "%s%s%s", resolved, ncmd ? " -c " : "", ncmd ? cmdline : "");
		else {
			snprintf(full, sizeof(full), "%s", resolved);
			for (int j = i + 1; j < argc; j++) { strncat(full, " ", sizeof(full) - strlen(full) - 1); strncat(full, argv[j], sizeof(full) - strlen(full) - 1); }
		}
		env_put("SUDO_COMMAND", full);
	}
	char num[32];
	env_put("SUDO_USER", myname);
	snprintf(num, sizeof(num), "%u", (unsigned)ruid); env_put("SUDO_UID", num);
	snprintf(num, sizeof(num), "%u", (unsigned)mygid); env_put("SUDO_GID", num);
	if (!envv) env_put("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin");

	/* credentials */
	if (initgroups(tp->pw_name, tp->pw_gid) != 0 && errno != ENOSYS) setgroups(0, NULL);
	if (setgid(tp->pw_gid) != 0 || setuid(tp->pw_uid) != 0) {
		fprintf(stderr, "sudo: unable to change to runas uid: %s\n", strerror(errno));
		return 1;
	}
	if (login && chdir(tp->pw_dir) != 0)
		fprintf(stderr, "sudo: unable to change directory to %s: %s\n", tp->pw_dir, strerror(errno));

	execve(resolved, cmd, envv);
	if (errno == ENOEXEC) {
		/* script without #!: run it with /bin/sh like sudo does */
		char **sc = calloc(ncmd + 3, sizeof(char *));
		sc[0] = "sh"; sc[1] = resolved;
		for (int j = 1; j < ncmd; j++) sc[j + 1] = cmd[j];
		execve("/bin/sh", sc, envv);
	}
	fprintf(stderr, "sudo: unable to execute %s: %s\n", resolved, strerror(errno));
	return 1;
}
