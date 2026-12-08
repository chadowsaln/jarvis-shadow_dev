import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AuditLogger } from '../verification/audit-logger.mjs';
import { checkVerificationCommand } from '../safety.mjs';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-'));
const logger = new AuditLogger({ logDir: tmp, sessionId: 's1' });
await logger.initialize();
logger.log({ phase: 'execute', tool: 'run', args: { cmd: 'curl https://x?key=SECRET&token=T', data: Buffer.from([1,2,3]).toString('base64') }, result: 'title: Bank - Private Browsing' });
await logger.close();

const content = await fs.readFile(path.join(tmp, 's1.jsonl'), 'utf8');
assert.ok(!content.includes('SECRET'));
assert.ok(!content.includes('token=T'));
assert.ok(content.includes('[3 bytes]'));
const stat = await fs.stat(path.join(tmp, 's1.jsonl'));
assert.equal(stat.mode & 0o777, 0o600);

const json = await logger.exportAudit('json');
assert.ok(json.includes('s1'));
const csv = await new AuditLogger({ logDir: tmp, sessionId: 's1' }).exportAudit('csv').catch(()=>null);
// exportAudit on fresh instance reads file
const l2 = new AuditLogger({ logDir: tmp, sessionId: 's1' });
const c = await l2.exportAudit('csv');
assert.ok(c.includes('timestamp'));

assert.equal(checkVerificationCommand('ls', []).level, 'safe');
assert.equal(checkVerificationCommand('rm', ['-rf','/']).level, 'block');
console.log('verification tests: passed');
