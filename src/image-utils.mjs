import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const MAX_IMAGE_DIM = 8192;
export const MAX_IMAGE_PIXELS = 20_000_000;
export const DEFAULT_INPUT_MAX_BYTES = 4 * 1024 * 1024;
export const DEFAULT_INPUT_TARGET_BYTES = Math.floor(3.5 * 1024 * 1024);
export const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export class BridgeError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    this.status = status;
  }
}

export function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function parsePngDimensions(buf) {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_MAGIC)) {
    return null;
  }
  const chunkType = buf.subarray(12, 16).toString('ascii');
  if (chunkType !== 'IHDR') {
    throw new BridgeError('INVALID_IMAGE', 'PNG missing leading IHDR chunk');
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return { width, height };
}

function parseJpegDimensions(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) {
    return null;
  }
  let offset = 2;
  while (offset < buf.length) {
    while (offset < buf.length && buf[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buf.length) break;
    const marker = buf[offset];
    offset += 1;

    // Standalone markers without length payload
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) {
      break;
    }
    if (offset + 2 > buf.length) {
      throw new BridgeError('INVALID_IMAGE', 'Truncated JPEG segment header');
    }
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buf.length) {
      throw new BridgeError('INVALID_IMAGE', 'Invalid JPEG segment length');
    }
    // SOF0 / SOF1 / SOF2 (baseline, extended sequential, progressive)
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (segLen < 7) {
        throw new BridgeError('INVALID_IMAGE', 'Truncated JPEG SOF segment');
      }
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      return { width, height };
    }
    offset += segLen;
  }
  throw new BridgeError('INVALID_IMAGE', 'JPEG SOF dimensions marker not found');
}

export function inspectImageBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    throw new BridgeError('INVALID_IMAGE', 'Image buffer is empty');
  }
  let mimeType;
  let ext;
  let dims;
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC)) {
    mimeType = 'image/png';
    ext = 'png';
    dims = parsePngDimensions(buf);
  } else if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    mimeType = 'image/jpeg';
    ext = 'jpg';
    dims = parseJpegDimensions(buf);
  } else {
    throw new BridgeError('UNSUPPORTED_IMAGE_FORMAT', 'Only PNG and JPEG images are supported');
  }
  if (
    !dims ||
    !Number.isInteger(dims.width) ||
    !Number.isInteger(dims.height) ||
    dims.width < 1 ||
    dims.height < 1 ||
    dims.width > MAX_IMAGE_DIM ||
    dims.height > MAX_IMAGE_DIM
  ) {
    throw new BridgeError(
      'IMAGE_DIMENSIONS_OUT_OF_RANGE',
      `Image dimensions must be between 1 and ${MAX_IMAGE_DIM} pixels`,
    );
  }
  if (dims.width * dims.height > MAX_IMAGE_PIXELS) {
    throw new BridgeError(
      'IMAGE_TOO_MANY_PIXELS',
      `Image exceeds ${MAX_IMAGE_PIXELS} pixels (${dims.width}x${dims.height})`,
    );
  }
  return {
    mimeType,
    ext,
    width: dims.width,
    height: dims.height,
    sizeBytes: buf.length,
    sha256: sha256Hex(buf),
  };
}

function compressOnMac(srcPath, outPath, maxDim, quality) {
  execFileSync(
    '/usr/bin/sips',
    [
      '-s',
      'format',
      'jpeg',
      '-s',
      'formatOptions',
      String(quality),
      '-Z',
      String(maxDim),
      srcPath,
      '--out',
      outPath,
    ],
    { stdio: 'pipe' },
  );
}

function compressOnWindows(srcPath, outPath, maxDim, quality) {
  const psScript = [
    'Add-Type -AssemblyName System.Drawing',
    '$src = $env:GD_IMG_SRC',
    '$dst = $env:GD_IMG_DST',
    '$maxDim = [int]$env:GD_IMG_MAX_DIM',
    '$quality = [long]$env:GD_IMG_QUALITY',
    '$img = [System.Drawing.Image]::FromFile($src)',
    'try {',
    '  $w = $img.Width; $h = $img.Height',
    '  if ($w -gt $maxDim -or $h -gt $maxDim) {',
    '    $scale = [Math]::Min($maxDim / $w, $maxDim / $h)',
    '    $nw = [Math]::Max(1, [int][Math]::Round($w * $scale))',
    '    $nh = [Math]::Max(1, [int][Math]::Round($h * $scale))',
    '  } else { $nw = $w; $nh = $h }',
    '  $bmp = New-Object System.Drawing.Bitmap($nw, $nh)',
    '  try {',
    '    $g = [System.Drawing.Graphics]::FromImage($bmp)',
    '    try {',
    '      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
    '      $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality',
    '      $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality',
    '      $g.DrawImage($img, 0, 0, $nw, $nh)',
    '    } finally { $g.Dispose() }',
    '    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq "image/jpeg" } | Select-Object -First 1',
    '    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)',
    '    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, $quality)',
    '    $bmp.Save($dst, $codec, $ep)',
    '  } finally { $bmp.Dispose() }',
    '} finally { $img.Dispose() }',
  ].join('; ');
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    stdio: 'pipe',
    env: {
      ...process.env,
      GD_IMG_SRC: srcPath,
      GD_IMG_DST: outPath,
      GD_IMG_MAX_DIM: String(maxDim),
      GD_IMG_QUALITY: String(quality),
    },
  });
}

export function prepareInputImage(
  sourcePath,
  destPathBase,
  {
    maxBytes = DEFAULT_INPUT_MAX_BYTES,
    targetBytes = DEFAULT_INPUT_TARGET_BYTES,
  } = {},
) {
  if (typeof sourcePath !== 'string' || !sourcePath.trim() || !existsSync(sourcePath)) {
    throw new BridgeError('FILE_NOT_FOUND', `Source image not found: ${sourcePath}`, 404);
  }
  const st = statSync(sourcePath);
  if (!st.isFile()) {
    throw new BridgeError('INVALID_IMAGE', `Source path is not a file: ${sourcePath}`);
  }
  const originalBuf = readFileSync(sourcePath);
  const originalMeta = inspectImageBuffer(originalBuf);

  mkdirSync(dirname(destPathBase), { recursive: true, mode: 0o700 });

  if (originalBuf.length <= maxBytes) {
    const finalPath = `${destPathBase}.${originalMeta.ext}`;
    writeFileSync(finalPath, originalBuf, { mode: 0o600 });
    return {
      ...originalMeta,
      path: finalPath,
      compressed: false,
      originalSizeBytes: originalBuf.length,
      originalMimeType: originalMeta.mimeType,
      originalSha256: originalMeta.sha256,
    };
  }

  const platform = process.platform;
  if (platform !== 'darwin' && platform !== 'win32') {
    throw new BridgeError(
      'COMPRESSOR_UNAVAILABLE',
      `Image exceeds ${maxBytes} bytes and no compressor is configured for ${platform}`,
    );
  }

  const dims = [2560, 1920, 1600];
  const qualities = [85, 75, 65];
  const tempFiles = [];
  let bestPath = null;
  let bestBuf = null;

  try {
    for (const maxDim of dims) {
      for (const quality of qualities) {
        const tmpOut = join(
          tmpdir(),
          `gd-dot-bridge-cmp-${process.pid}-${randomBytes(6).toString('hex')}.jpg`,
        );
        tempFiles.push(tmpOut);
        if (platform === 'darwin') {
          compressOnMac(sourcePath, tmpOut, maxDim, quality);
        } else {
          compressOnWindows(sourcePath, tmpOut, maxDim, quality);
        }
        const candidateBuf = readFileSync(tmpOut);
        if (candidateBuf.length <= maxBytes && (!bestBuf || candidateBuf.length < bestBuf.length)) {
          bestBuf = candidateBuf;
          bestPath = tmpOut;
        }
        if (candidateBuf.length <= targetBytes) {
          const meta = inspectImageBuffer(candidateBuf);
          const finalPath = `${destPathBase}.jpg`;
          copyFileSync(tmpOut, finalPath);
          return {
            ...meta,
            path: finalPath,
            compressed: true,
            originalSizeBytes: originalBuf.length,
            originalMimeType: originalMeta.mimeType,
            originalSha256: originalMeta.sha256,
            compression: { maxDim, quality },
          };
        }
      }
    }
    if (bestBuf && bestPath) {
      const meta = inspectImageBuffer(bestBuf);
      const finalPath = `${destPathBase}.jpg`;
      copyFileSync(bestPath, finalPath);
      return {
        ...meta,
        path: finalPath,
        compressed: true,
        originalSizeBytes: originalBuf.length,
        originalMimeType: originalMeta.mimeType,
        originalSha256: originalMeta.sha256,
      };
    }
    throw new BridgeError(
      'IMAGE_TOO_LARGE',
      `Could not compress image (${originalBuf.length} bytes) within ${maxBytes} bytes`,
    );
  } finally {
    for (const f of tempFiles) {
      rmSync(f, { force: true });
    }
  }
}
