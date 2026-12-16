import { readFile, writeFile } from 'node:fs/promises';

const [statePath, ...args] = process.argv.slice(2);
const state = JSON.parse(await readFile(statePath, 'utf8'));
state.calls.push(args);
const [area, action] = args;
const output = value => console.log(typeof value === 'string' ? value : JSON.stringify(value));
const remember = (locator, id) => { state.images[locator] = id; };
let ok = true;

if (area === 'version') output('linux/amd64');
else if (area === 'pull') {
  const ref = args.at(-1);
  const id = state.registry[ref];
  if (!id) ok = false;
  else { remember(ref, id); remember(id, id); }
} else if (area === 'image' && action === 'inspect') {
  const id = state.images[args[2]];
  if (id) output([{ Id: id, Os: 'linux', Architecture: 'amd64' }]);
  else ok = false;
} else if (area === 'image' && action === 'tag') {
  const id = state.images[args[2]];
  if (!id) ok = false;
  else remember(args[3], id);
} else if (area === 'image' && action === 'save') {
  const contents = Object.fromEntries(args.slice(4).map(ref => [ref, state.images[ref]]));
  await writeFile(args[3], JSON.stringify(contents));
} else if (area === 'image' && action === 'load') {
  const contents = JSON.parse(await readFile(args[3], 'utf8'));
  for (const [ref, id] of Object.entries(contents)) { remember(ref, id); remember(id, id); }
} else if (area === 'compose' && action === 'version') output('fixture compose');
else if (area === 'compose') {
  const spec = args.indexOf('up') > 0 ? 'up' : args.includes('down') ? 'down' : args.includes('stop') ? 'stop' : 'ps';
  const profiles = args.flatMap((arg, index) => arg === '--profile' ? [args[index + 1]] : []);
  const file = args[args.lastIndexOf('--file') + 1];
  if (spec === 'up') {
    const override = JSON.parse(await readFile(file, 'utf8'));
    const images = Object.fromEntries(profiles.map(profile => [profile, override.services[profile].image]));
    if (state.failAlias && Object.values(images).includes(state.failAlias)) ok = false;
    else state.running = images;
  } else if (spec === 'stop') {
    for (const name of args.slice(args.indexOf('stop') + 1)) delete state.running[name];
  } else if (spec === 'down') state.running = {};
  else output(Object.keys(state.running).map(role => ({ Service: role, State: 'running', Health: state.unhealthy ? 'unhealthy' : 'healthy' })));
} else ok = false;

await writeFile(statePath, JSON.stringify(state));
if (!ok) process.exitCode = 1;
