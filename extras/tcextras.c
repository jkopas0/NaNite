/*
 * Replacements for the non-BusyBox native programs in Tiny Core's base
 * system, for a machine with no disks, no network card and no modules.
 * Multi-call: behaviour is chosen by argv[0].
 *
 *   udevd udevadm blkid ldconfig loadcpufreq rotdash autoscan-devices
 *   locale uuidgen e2fsck mke2fs tune2fs mklost+found bcrypt zsync
 *   pccardctl pcmcia-check-broken-cis pcmcia-socket-startup visudo
 */
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

static const char *prog;

/* ---------------------------------------------------------------- udev */

struct node { const char *path; char type; int maj, min; mode_t mode; const char *group; int create; };

/* Devices present on the emulated machine, with permissions from
 * /etc/udev/rules.d/50-udev-default.rules (default: root:root 0660/0600). */
static const struct node nodes[] = {
	{ "/dev/zram0", 'b', 252, 0, 0600, "root", 1 },
	{ "/dev/rtc0", 'c', 253, 0, 0644, "root", 1 },
	{ "/dev/loop-control", 'c', 10, 237, 0660, "root", 1 },
	{ "/dev/cpu_dma_latency", 'c', 10, 60, 0600, "root", 1 },
	{ "/dev/hwrng", 'c', 10, 183, 0600, "root", 1 },
	{ "/dev/snapshot", 'c', 10, 231, 0600, "root", 1 },
	{ "/dev/null", 'c', 1, 3, 0666, NULL, 0 },
	{ "/dev/zero", 'c', 1, 5, 0666, NULL, 0 },
	{ "/dev/full", 'c', 1, 7, 0666, NULL, 0 },
	{ "/dev/random", 'c', 1, 8, 0666, NULL, 0 },
	{ "/dev/urandom", 'c', 1, 9, 0666, NULL, 0 },
	{ "/dev/mem", 'c', 1, 1, 0640, "staff", 0 },
	{ "/dev/kmem", 'c', 1, 2, 0640, "staff", 0 },
	{ "/dev/port", 'c', 1, 4, 0640, "staff", 0 },
	{ "/dev/tty", 'c', 5, 0, 0666, "staff", 0 },
	{ "/dev/ptmx", 'c', 5, 2, 0666, "staff", 0 },
	{ "/dev/ttyS0", 'c', 4, 64, 0660, "staff", 0 },
	{ "/dev/input/mice", 'c', 13, 63, 0660, "staff", 0 },
	{ "/dev/input/mouse0", 'c', 13, 32, 0660, "staff", 0 },
	{ "/dev/input/event0", 'c', 13, 64, 0660, "staff", 0 },
	{ "/dev/input/event1", 'c', 13, 65, 0660, "staff", 0 },
	{ "/dev/input/event2", 'c', 13, 66, 0660, "staff", 0 },
};

static gid_t groupid(const char *name)
{
	struct group *g = name ? getgrnam(name) : NULL;
	return g ? g->gr_gid : 0;
}

static void coldplug(void)
{
	char path[32];
	for (size_t i = 0; i < sizeof(nodes) / sizeof(nodes[0]); i++) {
		const struct node *n = &nodes[i];
		struct stat st;
		if (stat(n->path, &st) != 0) {
			if (!n->create) continue;
			mknod(n->path, (n->type == 'b' ? S_IFBLK : S_IFCHR) | n->mode, makedev(n->maj, n->min));
		}
		chown(n->path, 0, groupid(n->group));
		chmod(n->path, n->mode);
	}
	/* virtual consoles */
	for (int i = 0; i < 8; i++) {
		snprintf(path, sizeof(path), "/dev/tty%d", i);
		struct stat st;
		if (stat(path, &st) == 0 && st.st_uid == 0) { chown(path, 0, groupid("staff")); chmod(path, 0620); }
	}
	symlink("rtc0", "/dev/rtc");
}

static int udevd_main(int argc, char **argv)
{
	int daemon = 0;
	for (int i = 1; i < argc; i++) {
		if (!strcmp(argv[i], "--daemon") || !strcmp(argv[i], "-d")) daemon = 1;
		else if (!strcmp(argv[i], "--version")) { puts("174"); return 0; }
		else if (!strcmp(argv[i], "--help") || !strcmp(argv[i], "-h")) {
			printf("Usage: udevd OPTIONS\n"
			       "  --daemon\n  --debug\n  --children-max=<maximum number of workers>\n"
			       "  --exec-delay=<seconds to wait before executing RUN=>\n"
			       "  --resolve-names=early|late|never\n  --version\n  --help\n\n");
			return 0;
		}
	}
	if (getuid() != 0) { fprintf(stderr, "root privileges required\n"); return 1; }
	if (daemon) {
		pid_t pid = fork();
		if (pid < 0) return 1;
		if (pid > 0) return 0;
		setsid();
		chdir("/");
		int fd = open("/dev/null", O_RDWR);
		if (fd >= 0) { dup2(fd, 0); dup2(fd, 1); dup2(fd, 2); if (fd > 2) close(fd); }
	}
	signal(SIGHUP, SIG_IGN);
	for (;;) pause();
}

static int udevadm_main(int argc, char **argv)
{
	if (argc < 2) {
		fprintf(stderr, "Usage: udevadm [--help] [--version] [--debug] COMMAND [COMMAND OPTIONS]\n"
			"  info         query sysfs or the udev database\n"
			"  trigger      request events from the kernel\n"
			"  settle       wait for the event queue to finish\n"
			"  control      control the udev daemon\n"
			"  monitor      listen to kernel and udev events\n"
			"  test         test an event run\n"
			"  test-builtin test a built-in command\n\n");
		return 2;
	}
	const char *cmd = argv[1];
	if (!strcmp(cmd, "--version") || !strcmp(cmd, "version")) { puts("174"); return 0; }
	if (!strcmp(cmd, "trigger")) {
		if (getuid() != 0) { fprintf(stderr, "error: root privileges required\n"); return 1; }
		coldplug();
		return 0;
	}
	if (!strcmp(cmd, "settle") || !strcmp(cmd, "control")) return 0;
	if (!strcmp(cmd, "info")) {
		if (argc < 3) {
			fprintf(stderr, "Usage: udevadm info OPTIONS\n"
				"  --query=<type>             query device information:\n"
				"      name                     name of device node\n"
				"      symlink                  pointing to node\n"
				"      path                     sys device path\n"
				"      property                 the device properties\n"
				"      all                      all values\n"
				"  --path=<syspath>           sys device path used for query or attribute walk\n"
				"  --name=<name>              node or symlink name used for query or attribute walk\n"
				"  --root                     prepend dev directory to path names\n"
				"  --attribute-walk           print all key matches while walking along the chain\n"
				"                             of parent devices\n"
				"  --device-id-of-file=<file> print major:minor of device containing this file\n"
				"  --export-db                export the content of the udev database\n"
				"  --help\n\n");
			return 2;
		}
		fprintf(stderr, "device node not found\n");
		return 4;
	}
	if (!strcmp(cmd, "monitor")) {
		printf("monitor will print the received events for:\nUDEV - the event which udev sends out after rule processing\nKERNEL - the kernel uevent\n\n");
		fflush(stdout);
		for (;;) pause();
	}
	fprintf(stderr, "unknown command, try help\n\n");
	return 2;
}

/* --------------------------------------------------------------- misc */

static int blkid_main(int argc, char **argv)
{
	for (int i = 1; i < argc; i++) {
		if (!strcmp(argv[i], "-V") || !strcmp(argv[i], "--version")) {
			printf("blkid from util-linux 2.41.2  (libblkid 2.41.2, 22-Sep-2025)\n");
			return 0;
		}
	}
	/* no recognisable filesystems on this machine */
	return 2;
}

static int rotdash_main(int argc, char **argv)
{
	static const char spin[] = "|/-\\";
	if (argc < 2) return 1;
	if (chdir("/proc") != 0) return 1;
	for (int i = 0; access(argv[1], F_OK) == 0; i = (i + 1) & 3) {
		printf("%c", spin[i]);
		fflush(stdout);
		usleep(100000);
		printf("%c", '\b');
	}
	fflush(stdout);
	return 0;
}

static int locale_main(int argc, char **argv)
{
	static const char *cats[] = { "LC_CTYPE", "LC_NUMERIC", "LC_TIME", "LC_COLLATE", "LC_MONETARY",
		"LC_MESSAGES", "LC_PAPER", "LC_NAME", "LC_ADDRESS", "LC_TELEPHONE", "LC_MEASUREMENT",
		"LC_IDENTIFICATION" };
	if (argc > 1 && (!strcmp(argv[1], "-a") || !strcmp(argv[1], "--all-locales"))) {
		puts("C\nPOSIX");
		return 0;
	}
	if (argc > 1 && (!strcmp(argv[1], "-m") || !strcmp(argv[1], "--charmaps"))) {
		puts("ANSI_X3.4-1968");
		return 0;
	}
	const char *lang = getenv("LANG"), *all = getenv("LC_ALL");
	printf("LANG=%s\n", lang ? lang : "");
	for (size_t i = 0; i < sizeof(cats) / sizeof(cats[0]); i++) {
		const char *v = all && *all ? all : getenv(cats[i]);
		if (v && *v && !(all && *all)) printf("%s=%s\n", cats[i], v);
		else printf("%s=\"%s\"\n", cats[i], all && *all ? all : (lang && *lang ? lang : "POSIX"));
	}
	printf("LC_ALL=%s\n", all ? all : "");
	return 0;
}

static int uuidgen_main(int argc, char **argv)
{
	for (int i = 1; i < argc; i++) {
		if (!strcmp(argv[i], "-V") || !strcmp(argv[i], "--version")) { printf("uuidgen from util-linux 2.41.2\n"); return 0; }
		if (!strcmp(argv[i], "-h") || !strcmp(argv[i], "--help")) {
			printf("\nUsage:\n uuidgen [options]\n\nCreate a new UUID value.\n\nOptions:\n"
			       " -r, --random          generate random-based uuid\n"
			       " -t, --time            generate time-based uuid\n"
			       " -n, --namespace <ns>  generate hash-based uuid in this namespace\n"
			       "                         available namespaces: @dns @url @oid @x500\n"
			       " -N, --name <name>     generate hash-based uuid from this name\n"
			       " -m, --md5             generate md5 hash\n"
			       " -s, --sha1            generate sha1 hash\n"
			       " -6, --time-v6         generate time-based v6 uuid\n"
			       " -7, --time-v7         generate time-based v7 uuid\n"
			       " -x, --hex             interpret name as hex string\n"
			       " -C, --count <num>     generate more uuids in loop\n"
			       " -h, --help            display this help\n"
			       " -V, --version         display version\n\n"
			       "For more details see uuidgen(1).\n");
			return 0;
		}
	}
	FILE *f = fopen("/proc/sys/kernel/random/uuid", "r");
	char buf[64] = "";
	if (f) { fgets(buf, sizeof(buf), f); fclose(f); }
	fputs(buf, stdout);
	return 0;
}

static int autoscan_main(int argc, char **argv)
{
	/* prints mountable partitions from /proc/partitions; there are none */
	return 0;
}

static int e2fs_main(int argc, char **argv)
{
	const char *b = prog;
	if (argc < 2) {
		if (!strcmp(b, "e2fsck"))
			fprintf(stderr, "Usage: e2fsck [-panyrcdfktvDFV] [-b superblock] [-B blocksize]\n"
				"\t\t[-l|-L bad_blocks_file] [-C fd] [-j external_journal]\n"
				"\t\t[-E extended-options] [-z undo_file] device\n\n"
				"Emergency help:\n"
				" -p                   Automatic repair (no questions)\n"
				" -n                   Make no changes to the filesystem\n"
				" -y                   Assume \"yes\" to all questions\n"
				" -c                   Check for bad blocks and add them to the badblock list\n"
				" -f                   Force checking even if filesystem is marked clean\n"
				" -v                   Be verbose\n"
				" -b superblock        Use alternative superblock\n"
				" -B blocksize         Force blocksize when looking for superblock\n"
				" -j external_journal  Set location of the external journal\n"
				" -l bad_blocks_file   Add to badblocks list\n"
				" -L bad_blocks_file   Set badblocks list\n"
				" -z undo_file         Create an undo file\n");
		else if (!strcmp(b, "mke2fs"))
			fprintf(stderr, "Usage: mke2fs [-c|-l filename] [-b block-size] [-C cluster-size]\n"
				"\t[-i bytes-per-inode] [-I inode-size] [-J journal-options]\n"
				"\t[-G flex-group-size] [-N number-of-inodes] [-d root-directory|tarball]\n"
				"\t[-m reserved-blocks-percentage] [-o creator-os]\n"
				"\t[-g blocks-per-group] [-L volume-label] [-M last-mounted-directory]\n"
				"\t[-O feature[,...]] [-r fs-revision] [-E extended-option[,...]]\n"
				"\t[-t fs-type] [-T usage-type ] [-U UUID] [-e errors_behavior][-z undo_file]\n"
				"\t[-jnqvDFSV] device [blocks-count]\n");
		else if (!strcmp(b, "tune2fs"))
			fprintf(stderr, "tune2fs 1.47.3 (8-Jul-2025)\nUsage: tune2fs [-c max_mounts_count] [-e errors_behavior] [-f] [-g group]\n"
				"\t[-i interval[d|m|w]] [-j] [-J journal_options] [-l]\n"
				"\t[-m reserved_blocks_percent] [-o [^]mount_options[,...]]\n"
				"\t[-r reserved_blocks_count] [-u user] [-C mount_count]\n"
				"\t[-L volume_label] [-M last_mounted_dir]\n"
				"\t[-O [^]feature[,...]] [-Q quota_options]\n"
				"\t[-E extended-option[,...]] [-T last_check_time] [-U UUID]\n"
				"\t[-I new_inode_size] [-z undo_file] device\n");
		else
			fprintf(stderr, "Usage: %s\n", b);
		return !strcmp(b, "e2fsck") ? 16 : 1;
	}
	const char *dev = argv[argc - 1];
	if (!strcmp(b, "mklost+found")) {
		if (mkdir("lost+found", 0700) != 0) { perror("mkdir"); return 1; }
		return 0;
	}
	if (!strcmp(b, "mke2fs")) fprintf(stderr, "mke2fs 1.47.3 (8-Jul-2025)\n");
	if (!strcmp(b, "e2fsck")) fprintf(stderr, "e2fsck 1.47.3 (8-Jul-2025)\n");
	int fd = open(dev, O_RDONLY);
	if (fd < 0) {
		fprintf(stderr, "%s: %s while trying to open %s\n", b, strerror(errno), dev);
		return 8;
	}
	close(fd);
	if (!strcmp(b, "e2fsck"))
		fprintf(stderr, "ext2fs_open2: Bad magic number in super-block\n"
			"e2fsck: Superblock invalid, trying backup blocks....\n"
			"e2fsck: Bad magic number in super-block while trying to open %s\n", dev);
	else
		fprintf(stderr, "%s: Bad magic number in super-block while trying to open %s\n", b, dev);
	return 8;
}

static int bcrypt_main(int argc, char **argv)
{
	fprintf(stderr, "Usage is: %s -[orc][-sN] file1 file2..\n"
		"  -o Write output to standard out\n"
		"  -r Do NOT remove input files after processing\n"
		"  -c Do NOT compress files before encryption\n"
		"  -sN How many times to overwrite input files with random data\n", argv[0]);
	return 1;
}

static int zsync_main(int argc, char **argv)
{
	for (int i = 1; i < argc; i++)
		if (!strcmp(argv[i], "-V")) { printf("zsync v0.6.4 (compiled Jun 21 2026 11:27:18)\n"
			"By Colin Phipps <cph@moria.org.uk>\n"
			"Published under the Artistic License v2, see the COPYING file for details.\n"); return 0; }
	if (argc < 2) { fprintf(stderr, "No .zsync file specified.\nUsage: zsync http://example.com/some/filename.zsync\n"); return 3; }
	fprintf(stderr, "could not read control file from URL %s\n", argv[argc - 1]);
	return 3;
}

static int visudo_main(int argc, char **argv)
{
	if (geteuid() != 0) { fprintf(stderr, "visudo: /etc/sudoers: Permission denied\n"); return 1; }
	pid_t pid = fork();
	if (pid == 0) {
		const char *ed = "/bin/vi";
		execl(ed, "vi", "/etc/sudoers", (char *)0);
		_exit(127);
	}
	int st;
	waitpid(pid, &st, 0);
	return 0;
}

static int true_main(int argc, char **argv) { return 0; }

struct applet { const char *name; int (*main)(int, char **); };
static const struct applet applets[] = {
	{ "udevd", udevd_main }, { "udevadm", udevadm_main }, { "blkid", blkid_main },
	{ "ldconfig", true_main }, { "loadcpufreq", true_main }, { "rotdash", rotdash_main },
	{ "autoscan-devices", autoscan_main }, { "locale", locale_main }, { "uuidgen", uuidgen_main },
	{ "e2fsck", e2fs_main }, { "mke2fs", e2fs_main }, { "tune2fs", e2fs_main },
	{ "mklost+found", e2fs_main }, { "bcrypt", bcrypt_main }, { "zsync", zsync_main },
	{ "pccardctl", true_main }, { "pcmcia-check-broken-cis", true_main },
	{ "pcmcia-socket-startup", true_main }, { "visudo", visudo_main },
};

int main(int argc, char **argv)
{
	prog = strrchr(argv[0], '/') ? strrchr(argv[0], '/') + 1 : argv[0];
	for (size_t i = 0; i < sizeof(applets) / sizeof(applets[0]); i++)
		if (!strcmp(prog, applets[i].name)) return applets[i].main(argc, argv);
	fprintf(stderr, "%s: applet not found\n", prog);
	return 127;
}
