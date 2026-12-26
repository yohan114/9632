'use strict';

// Validation constants and guards for battery / tyre unit photographs.
// Database persistence runs through async PostgreSQL repositories.

const MAX_PHOTOS = 6;
const PHOTO_RE = /^data:image\/(png|jpe?g|webp);base64,/;

function photoError(p) {
  if (!p) return null;
  if (!PHOTO_RE.test(String(p))) return { status: 400, error: 'Photo must be a PNG, JPEG or WebP image' };
  if (String(p).length > 900000) return { status: 413, error: 'Image too large — please choose a smaller photo (max ~700 KB)' };
  return null;
}

module.exports = { MAX_PHOTOS, photoError };
