const SCRIPTS = ['~/projects/hello.sh', '~/hello.sh'];

export default {
  id: 'run', title: 'Running the machine', icon: 'cpu', tier: 2, requires: ['make'],
  blurb: 'Processes, Ctrl+C, root, and your first script.',
  skills: ['list and stop programs', 'act as root with sudo', 'write and run a script'],
  setup: () => ({ files: [{ path: '~/projects', owner: 'user', dir: true, mode: 0o755 }] }),
  quests: [
    { id: 'ps', title: "What's running?",
      intro: 'Every running program is a process, with a number called its PID.',
      goal: 'List the processes running in your session.', try: 'ps',
      hints: ['The command is two letters: `ps`, for "process status".'],
      learn: '`ps` lists processes. Even this small system is running a dozen of them.',
      check: (s) => s.saw(/^\s*PID\s+\S/) },
    { id: 'interrupt', title: 'Stop!',
      intro: 'Sometimes a program takes too long, or never ends.',
      goal: 'Start a command that waits for five minutes, then stop it before it finishes.', try: 'sleep 300',
      solve: () => ['sleep 300\n', { wait: 2500 }, '\x03'],
      hints: ['`sleep` waits for a number of seconds. While it waits, hold Ctrl and press C (the ^C key on a phone).'],
      learn: 'Ctrl+C interrupts the program in front of you. Ctrl+Z pauses it instead; `fg` brings it back.',
      // result: a sleep that ended well before its five minutes were up
      parTime: 40, check: (s, mem) => {
        const on = s.procs.includes('sleep');
        if (on) mem.since ??= Date.now();
        return !!mem.since && !on && Date.now() - mem.since < 280000;
      } },
    { id: 'sudo', title: 'Superuser',
      intro: 'Some things only the administrator, called root, may do.',
      goal: 'Ask the machine who you are, but as root.', try: 'sudo whoami',
      hints: ['Put `sudo` in front of a command to run it as root.'],
      learn: '`sudo` runs one command as root. Root can change or delete anything, so use it only when a command needs it.',
      check: (s) => s.line('root') || s.saw(/\buid=0\(root\)/) },
    { id: 'script', title: 'Your first script',
      intro: 'A script is a text file full of commands. To run it like a program, it must be marked executable.',
      goal: 'Create `hello.sh` in `~/projects` holding a command that prints a greeting, and make it executable.',
      try: "echo 'echo Hello from my script' > hello.sh && chmod +x hello.sh",
      hints: ['Write the file like you wrote `notes.txt`; its text is itself an `echo` command. Then `chmod +x` adds the execute permission.'],
      learn: '`chmod +x` sets the execute permission. `ls -l` shows permissions as letters like `-rwxr-xr-x`.',
      paths: SCRIPTS, par: 2, parTime: 120,
      check: (s) => SCRIPTS.some(p => s.files[p]?.type === 'file' && (s.files[p].mode & 0o111) && s.files[p].text?.trim() && s.changed(p)) },
    { id: 'run-script', title: 'Run it',
      goal: 'Run your script.', try: './hello.sh',
      hints: ['Programs in the current directory need `./` in front of their name.'],
      learn: '`./` means "the file right here". The shell looks for other commands in a list of directories called `PATH`; try `echo $PATH`.',
      // result: what the script says it prints, on a line of its own
      paths: SCRIPTS, check: (s) => {
        const said = SCRIPTS.flatMap(p => (s.files[p]?.text || '').split('\n'))
          .map(l => l.match(/^\s*(?:echo|printf)\s+(?:-\w+\s+)?(.*?)\s*$/)?.[1]).filter(Boolean)
          .map(a => a.replace(/^(['"])(.*)\1$/, '$2').replace(/\\n$/, '').trim()).filter(Boolean);
        return said.some(t => s.line(t)) || s.ran('hello.sh') || s.ran('sh', /hello\.sh/);
      } },
  ],
};
