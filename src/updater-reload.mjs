// Started by a deploy, to reload the hourly job that may have run it: node updater-reload.mjs <home> <uid> <deploy's pid> <label>...
import { reloadUpdaters } from './deploy.mjs';

const [home, uid, parent, ...labels] = process.argv.slice(2);
const parentAlive = () => { try { process.kill(Number(parent), 0); return true; } catch (e) { return e.code === 'EPERM'; } };
reloadUpdaters({ home, uid: Number(uid), labels, parentAlive });
