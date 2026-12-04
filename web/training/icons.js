// Chapter icons: name -> the inside of a 24x24 SVG symbol. installIcons()
// adds them to the page's sprite as #i-t-<name>, so a new chapter brings its
// own icon instead of editing index.html.
export const ICONS = {
  prompt: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 10 3 2.5L7 15m5 0h5"/>',
  compass: '<circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2 5-5 2 2-5 5-2Z"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm9 4v6m-3-3h6"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>',
  net: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3Z"/>',
  pencil: '<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4Zm9.5-13.5 4 4"/>',
  cpu: '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M10 10h4v4h-4zM9 2v4m6-4v4M9 18v4m6-4v4M2 9h4m-4 6h4m12-6h4m-4 6h4"/>',
  flag: '<path d="M5 21V4m0 0h11l-2 4 2 4H5"/>',
  key: '<circle cx="8" cy="15" r="4.5"/><path d="m11.2 11.8 8.3-8.3m-3 3 2.5 2.5m-5-.5 2 2"/>',
  steps: '<ellipse cx="8" cy="7.5" rx="2.6" ry="4"/><path d="M5.6 14h4.8v1.6a2.4 2.4 0 0 1-4.8 0Z"/><ellipse cx="16" cy="10" rx="2.6" ry="4"/><path d="M13.6 16.5h4.8v1.6a2.4 2.4 0 0 1-4.8 0Z"/>',
  door: '<path d="M6 21V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v17M3 21h18M14.5 12v.5"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 12.5 9 5 9-5M3 17l9 5 9-5"/>',
  radar: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4.5"/><path d="m12 12 6.4-6.4"/>',
  report: '<path d="M6 3h8l4 4v14H6Z"/><path d="M14 3v4h4M9 12h6m-6 4h6"/>',
  args: '<path d="M8 4H6a1 1 0 0 0-1 1v5l-2 2 2 2v5a1 1 0 0 0 1 1h2m8-16h2a1 1 0 0 1 1 1v5l2 2-2 2v5a1 1 0 0 1-1 1h-2"/><circle cx="10" cy="12" r=".6"/><circle cx="14" cy="12" r=".6"/>',
  branch: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="7" r="2"/><path d="M6 7v10m12-8c0 4-6 3-11.5 8.5"/>',
  loop: '<path d="M4 12a8 8 0 0 1 14-5.3M20 12a8 8 0 0 1-14 5.3"/><path d="M18.5 3v4h-4M5.5 21v-4h4"/>',
  funnel: '<path d="M3 4h18l-7 8.5V19l-4 2v-8.5Z"/>',
  shield: '<path d="M12 3 4.5 6v5.5c0 4.5 3.2 8 7.5 9.5 4.3-1.5 7.5-5 7.5-9.5V6Z"/><path d="m9 12 2 2 4-4"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>',
  kit: '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m-3 4v5m-2.5-2.5h5"/>',
};

export function installIcons(doc = document) {
  const NS = 'http://www.w3.org/2000/svg';
  let sprite = doc.getElementById('t-icons');
  if (!sprite) {
    sprite = doc.createElementNS(NS, 'svg');
    sprite.id = 't-icons';
    sprite.setAttribute('width', '0'); sprite.setAttribute('height', '0');
    sprite.setAttribute('aria-hidden', 'true');
    sprite.style.position = 'absolute';
    doc.body.prepend(sprite);
  }
  for (const [name, inner] of Object.entries(ICONS)) {
    if (doc.getElementById(`i-t-${name}`)) continue;
    const s = doc.createElementNS(NS, 'symbol');
    s.id = `i-t-${name}`;
    s.setAttribute('viewBox', '0 0 24 24');
    s.innerHTML = inner;
    sprite.append(s);
  }
}
