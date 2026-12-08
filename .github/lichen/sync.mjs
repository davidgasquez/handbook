import { execFileSync } from 'node:child_process';
import { now as tid } from '@atcute/tid';
import { checkNewNoteTitle, checkRevision } from '@lichen-wiki/client/check';
import { COLLECTIONS } from '@lichen-wiki/client/collections';
import { createDiff } from '@lichen-wiki/client/diff';
import { RECORD_LIMITS } from '@lichen-wiki/client/limits';
import { normalizeLineEndings } from '@lichen-wiki/client/text';
import { newNoteWrites, revisionWrite, snapshotWrite } from '@lichen-wiki/client/writes';

const handle = 'davidgasquez.com';
const did = 'did:plc:4z5i7njrld66ew36htufcwry';
const wikiSlug = 'handbook';
const wikiRef = `at://${did}/${COLLECTIONS.wiki}/${wikiSlug}`;

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 });
}

function readNotes() {
  const notes = new Map();
  for (const file of git('ls-tree', '-z', '--name-only', 'HEAD').split('\0')) {
    if (!file.endsWith('.md') || file === 'AGENTS.md') continue;
    const title = file.slice(0, -3);
    let content = normalizeLineEndings(git('show', `HEAD:${file}`));
    if (file === 'README.md') {
      // Lichen blocks the Unsplash host. Keep this cover off the public mirror.
      content = content
        .replace(/^!\[book\]\(https:\/\/images\.unsplash\.com\/photo-1483546363825-7ebf25fb7513\?[^)]+\)\n\n/m, '')
        .replace(/\n\n---\n\n_Photo by \[Jan Kahánek\]\([^\n]+\) on \[Unsplash\]\(https:\/\/unsplash\.com\)_\n?$/, '\n');
    }
    const { slug, problem } = checkNewNoteTitle(title);
    const invalid = problem ?? checkRevision(content, undefined, []);
    if (invalid) throw new Error(`${file}: ${invalid.code}`);
    if (notes.has(slug)) throw new Error(`Multiple notes use the slug ${slug}`);
    notes.set(slug, { title, content });
  }
  if (!notes.has('readme')) throw new Error('Expected README.md in Git');
  return notes;
}

async function request(url, options = {}) {
  const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(30_000) });
  if (response.ok) return response.json();
  const { error } = await response.json().catch(() => ({}));
  const code = /^[a-zA-Z0-9]+$/.test(error ?? '') ? ` ${error}` : '';
  throw new Error(`${url.pathname}: HTTP ${response.status}${code}`);
}

async function sync(publish) {
  const source = readNotes();
  const identity = await request(new URL(`https://plc.directory/${did}`));
  const pds = new URL(identity.service?.find(service => service.id === '#atproto_pds')?.serviceEndpoint);
  if (identity.id !== did || pds.protocol !== 'https:' || pds.href !== `${pds.origin}/`) {
    throw new Error(`Unexpected PDS for ${did}`);
  }

  function read(method, params) {
    const url = new URL(`/xrpc/${method}`, pds);
    url.search = new URLSearchParams(params);
    return request(url);
  }

  function post(method, body, accessJwt) {
    return request(new URL(`/xrpc/${method}`, pds), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(accessJwt && { authorization: `Bearer ${accessJwt}` }),
      },
      body: JSON.stringify(body),
    });
  }

  async function list(collection) {
    const records = [];
    let cursor;
    do {
      const page = await read('com.atproto.repo.listRecords', {
        repo: did, collection, limit: 100, ...(cursor && { cursor }),
      });
      records.push(...page.records.filter(({ value }) => value.wikiRef === wikiRef));
      cursor = page.cursor;
    } while (cursor);
    return records;
  }

  let { cid: swapCommit } = await read('com.atproto.sync.getLatestCommit', { did });
  const [wiki, notes, snapshots, members] = await Promise.all([
    read('com.atproto.repo.getRecord', { repo: did, collection: COLLECTIONS.wiki, rkey: wikiSlug }),
    list(COLLECTIONS.note),
    list(COLLECTIONS.noteSnapshot),
    list(COLLECTIONS.membership),
  ]);
  if (wiki.uri !== wikiRef || wiki.value.visibility !== 'public') throw new Error('Expected the public Handbook wiki');
  if (members.some(({ value }) => value.memberDid !== did && value.role !== 'viewer')) {
    throw new Error('The Handbook mirror must have no other editors');
  }

  const current = new Map();
  const snapshotsByNote = new Map(snapshots.map(({ value }) => [value.noteRef, value]));
  for (const { uri, value } of notes) {
    const snapshot = snapshotsByNote.get(uri);
    if (!snapshot?.atRevision || snapshot.slug !== value.slug || current.has(value.slug)) {
      throw new Error(`Missing or ambiguous snapshot for ${value.slug}`);
    }
    current.set(value.slug, snapshot);
  }

  const createdAt = new Date().toISOString();
  const message = `Sync https://github.com/davidgasquez/handbook/commit/${git('rev-parse', 'HEAD').trim()}`;
  const changes = [];
  for (const [slug, desired] of source) {
    if (!current.has(slug)) {
      const { note, revision, snapshot } = newNoteWrites(did, { ...desired, wikiRef, slug, message, createdAt });
      changes.push({ label: `Create ${slug}`, creates: [note, revision, snapshot] });
    }
  }
  for (const [slug, previous] of current) {
    const desired = source.get(slug);
    const { title, content } = desired ?? previous;
    const status = desired ? 'live' : 'deleted';
    const previousStatus = previous.status ?? 'live';
    if (title === previous.title && content === previous.content && status === previousStatus) continue;

    const revision = revisionWrite(did, tid(), {
      noteRef: previous.noteRef, parentRevision: previous.atRevision, diff: createDiff(previous.content, content),
      message, createdAt, title: title === previous.title ? undefined : title,
      status: status === previousStatus ? undefined : status,
    });
    const snapshot = snapshotWrite(did, {
      noteRef: previous.noteRef, wikiRef, slug, title, content, status, atRevision: revision.uri, createdAt,
    });
    const action = status === 'deleted' ? 'Remove' : previousStatus === 'deleted' ? 'Restore' : 'Update';
    changes.push({ label: `${action} ${slug}`, creates: [revision], update: snapshot });
  }

  // One transaction per note, so the revision and its snapshot always agree on retry.
  const transactions = changes.map(({ label, creates, update }) => {
    const writes = [...creates, ...(update ? [update] : [])].map(write => {
      const { collection, rkey, record: value } = write;
      if (collection === COLLECTIONS.noteRevision && Buffer.byteLength(value.diff) > RECORD_LIMITS.revision.diff) {
        throw new Error(`${label}: revision exceeds Lichen's limit`);
      }
      return { $type: `com.atproto.repo.applyWrites#${write === update ? 'update' : 'create'}`, collection, rkey, value };
    });
    if (Buffer.byteLength(JSON.stringify(writes)) > 990_000) throw new Error(`${label}: PDS request is too large`);
    return writes;
  });

  console.log(`${source.size} notes, ${changes.length} changes${publish ? '' : ' (dry run)'}`);
  for (const { label } of changes) console.log(label);
  if (!publish || !changes.length) return;

  const password = process.env.LICHEN_APP_PASSWORD;
  if (!password) throw new Error('Set LICHEN_APP_PASSWORD to publish');
  const session = await post('com.atproto.server.createSession', { identifier: handle, password });
  if (session.did !== did || !session.accessJwt) throw new Error('Unexpected AT Protocol account');
  for (const writes of transactions) {
    const result = await post('com.atproto.repo.applyWrites', { repo: did, swapCommit, writes }, session.accessJwt);
    swapCommit = result.commit?.cid;
    if (!swapCommit) throw new Error('PDS did not return the new commit CID');
  }
}

try {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && args[0] !== '--publish')) throw new Error('Usage: sync.mjs [--publish]');
  await sync(args[0] === '--publish');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
