import { reEsc } from '../../lib.js';

export default {
  id: 'net', title: 'Network', icon: 'net', tier: 2, requires: ['around'],
  blurb: 'Your address, your gateway, ping and names.',
  skills: ['find your address and gateway', 'check a host answers', 'look up names'],
  quests: [
    { id: 'ifconfig', title: 'Your address',
      intro: 'This practice machine has a network card, `eth0`, plugged into a small network of its own.',
      goal: "Find this machine's IP address.", try: 'ifconfig eth0',
      hints: ['`ifconfig` shows the network interfaces. Look for `inet addr`.'],
      learn: '`inet addr` is this machine\'s IP address, something like `10.0.2.15`. A router handed it out when the machine booted (that is DHCP).',
      check: (s) => !!s.ip && s.saw(new RegExp(`(^|[^\\d.])${reEsc(s.ip)}([^\\d.]|$)`)) },
    { id: 'route', title: 'The way out',
      goal: 'Find out where this machine sends traffic for other networks.', try: 'route -n',
      hints: ['The routing table holds the answer; `route` shows it, and `-n` prints numbers instead of names.'],
      learn: 'The `0.0.0.0` line is the default route: anything not on this network goes to the gateway, `10.0.2.2`.',
      check: (s) => s.saw(/^(0\.0\.0\.0|default)\s+(10\.0\.2\.2|gateway)\b/) },
    { id: 'ping', title: 'Anybody there?',
      goal: 'Check that the gateway answers, three times.', try: 'ping -c 3 gateway', solve: () => ['ping -c 3 gateway\n', { wait: 4000 }],
      hints: ['`ping` sends small "are you there?" packets. `-c` sets how many; without it, stop with Ctrl+C. The gateway is reachable by the name `gateway`.'],
      learn: 'Each reply shows how long the round trip took. `ping` is the first thing to try when the network seems broken.',
      check: (s) => s.out.filter(l => /bytes from (10\.0\.2\.2|gateway)\b/.test(l)).length >= 3 },
    { id: 'dns', title: 'Names and numbers',
      goal: 'Ask the name server which address the name `gateway` has.', try: 'nslookup gateway',
      hints: ['`nslookup` asks a DNS server about a name.'],
      learn: 'DNS turns names into addresses. `cat /etc/resolv.conf` shows which server this machine asks.',
      // result: the name and its address side by side, from any tool that resolved it
      check: (s) => s.saw(/\bgateway\b.*\b10\.0\.2\.2\b|\b10\.0\.2\.2\b.*\bgateway\b/) },
  ],
};
