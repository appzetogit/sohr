import fs from 'fs/promises';
import { createReadStream } from 'fs';
import path from 'path';
import crypto from 'crypto';
import { ValidationError, NotFoundError } from '../core/auth/errors.js';

/**
 * Storage for sensitive documents (KYC: PAN, Aadhaar, MSME, agreements).
 *
 * Unlike the public uploads folder, nothing here is served statically by Express or
 * nginx. Files are read back only through authenticated routes that check the caller
 * may see them. Keep PRIVATE_UPLOAD_ROOT outside UPLOAD_STORAGE_ROOT.
 */
const PRIVATE_ROOT = path.resolve(
    process.env.PRIVATE_UPLOAD_ROOT ||
        (process.env.NODE_ENV === 'production' ? '/var/www/private_uploads' : 'private_uploads')
);

const MAX_BYTES = Number(process.env.PRIVATE_UPLOAD_MAX_MB || 10) * 1024 * 1024;

/** Sniff the real type from the file's first bytes; the client's mimetype is not trusted. */
function detectType(buffer) {
    if (!buffer || buffer.length < 12) return null;
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return { ext: '.jpg', mime: 'image/jpeg' };
    if (buffer.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
        return { ext: '.png', mime: 'image/png' };
    }
    if (buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP') {
        return { ext: '.webp', mime: 'image/webp' };
    }
    if (buffer.slice(0, 5).toString('ascii') === '%PDF-') return { ext: '.pdf', mime: 'application/pdf' };
    return null;
}

const MIME_BY_EXT = { '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.pdf': 'application/pdf' };
const KEY_PATTERN = /^[a-zA-Z0-9_-]+(\/[a-zA-Z0-9_-]+)*\/[0-9]+-[a-f0-9]{16}\.(jpg|png|webp|pdf)$/;

/**
 * Save a document and return its storage key (a relative path, never a URL).
 * @param {Buffer} buffer
 * @param {string} folder e.g. `kyc/<restaurantId>`
 */
export async function savePrivateFile(buffer, folder) {
    if (!buffer || !buffer.length) throw new ValidationError('File is required');
    if (buffer.length > MAX_BYTES) {
        throw new ValidationError(`File is too large. Maximum is ${Math.floor(MAX_BYTES / (1024 * 1024))} MB`);
    }
    const type = detectType(buffer);
    if (!type) throw new ValidationError('Only JPG, PNG, WEBP or PDF files are allowed');

    const safeFolder = String(folder || '')
        .replace(/\\/g, '/')
        .split('/')
        .filter((part) => /^[a-zA-Z0-9_-]+$/.test(part))
        .join('/');
    if (!safeFolder) throw new ValidationError('Invalid folder');

    const name = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${type.ext}`;
    const dir = path.join(PRIVATE_ROOT, safeFolder);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, name), buffer, { mode: 0o600 });
    return `${safeFolder}/${name}`;
}

/** Resolve a key to an absolute path, refusing anything that escapes the private root. */
function resolveKey(key) {
    const k = String(key || '');
    if (!KEY_PATTERN.test(k)) throw new NotFoundError('Document not found');
    const full = path.resolve(PRIVATE_ROOT, k);
    if (!full.startsWith(PRIVATE_ROOT + path.sep)) throw new NotFoundError('Document not found');
    return full;
}

/** Stream a stored document to an Express response. */
export async function sendPrivateFile(res, key, downloadName = 'document') {
    const full = resolveKey(key);
    try {
        await fs.access(full);
    } catch {
        throw new NotFoundError('Document not found');
    }
    const ext = path.extname(full).toLowerCase();
    res.setHeader('Content-Type', MIME_BY_EXT[ext] || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="${downloadName}${ext}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    createReadStream(full).pipe(res);
}

export async function deletePrivateFile(key) {
    try {
        await fs.unlink(resolveKey(key));
    } catch {
        /* already gone */
    }
}
