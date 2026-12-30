export interface EncodedImageResult {
  blob: Blob;
  fileName: string;
  mimeType: string;
  originalSize: number;
  finalSize: number;
  compressed: boolean;
}

export interface EncodeImageOptions {
  /** Skip recompression and return the original blob untouched. */
  keepOriginal?: boolean;
  fileName?: string;
  maxEdge?: number;
  webpQuality?: number;
}

const DEFAULT_MAX_EDGE = 1568;
const DEFAULT_WEBP_QUALITY = 0.86;
const JPEG_QUALITY = 0.88;
// Only replace the original when the re-encoded blob saves at least 10%.
const MAX_ACCEPTABLE_SIZE_RATIO = 0.9;

function getFileName(file: Blob, override?: string): string {
  if (override && override.trim()) return override.trim();
  if (typeof File !== 'undefined' && file instanceof File && file.name) return file.name;
  return 'screenshot.png';
}

function originalResult(file: Blob, fileName: string): EncodedImageResult {
  const mimeType = (file.type || 'application/octet-stream').toLowerCase();
  return {
    blob: file,
    fileName,
    mimeType,
    originalSize: file.size,
    finalSize: file.size,
    compressed: false,
  };
}

function withMimeExtension(fileName: string, mimeType: string): string {
  const ext =
    mimeType === 'image/webp'
      ? '.webp'
      : mimeType === 'image/jpeg'
        ? '.jpg'
        : mimeType === 'image/png'
          ? '.png'
          : '';
  if (!ext) return fileName;
  const base = fileName.replace(/\.[^./\\]+$/, '');
  return `${base || 'screenshot'}${ext}`;
}

interface DecodedImage {
  source: CanvasImageSource;
  width: number;
  height: number;
  release: () => void;
}

async function decodeImage(blob: Blob): Promise<DecodedImage> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        release: () => {
          try {
            bitmap.close();
          } catch {
            // ignore
          }
        },
      };
    } catch {
      // Fall back to <img> + ObjectURL (older browsers / unsupported formats).
    }
  }

  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('图片解码失败'));
      el.src = url;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      release: () => URL.revokeObjectURL(url),
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), type, quality);
    } catch {
      resolve(null);
    }
  });
}

function canvasHasTransparency(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  mimeType: string
): boolean {
  if (mimeType === 'image/jpeg') return false;
  try {
    const data = ctx.getImageData(0, 0, width, height).data;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] < 255) return true;
    }
    return false;
  } catch {
    // If pixels cannot be inspected, preserve alpha by assuming transparency.
    return true;
  }
}

/**
 * Downscale and re-encode a pasted/selected image before upload.
 * GIF/SVG and "keep original" are returned unchanged. Any failure falls back
 * silently to the original blob.
 */
export async function encodeImageForUpload(
  file: Blob,
  options: EncodeImageOptions = {}
): Promise<EncodedImageResult> {
  const originalName = getFileName(file, options.fileName);
  const mimeType = (file.type || '').toLowerCase();

  if (options.keepOriginal || mimeType === 'image/gif' || mimeType === 'image/svg+xml') {
    return originalResult(file, originalName);
  }

  let decoded: DecodedImage | null = null;
  try {
    decoded = await decodeImage(file);
    const { source, width, height } = decoded;
    if (!width || !height) return originalResult(file, originalName);

    const maxEdge = options.maxEdge && options.maxEdge > 0 ? options.maxEdge : DEFAULT_MAX_EDGE;
    const scale = Math.min(1, maxEdge / Math.max(width, height));
    const targetWidth = Math.max(1, Math.round(width * scale));
    const targetHeight = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return originalResult(file, originalName);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, targetWidth, targetHeight);

    let candidate: Blob | null = null;
    const webp = await canvasToBlob(canvas, 'image/webp', options.webpQuality ?? DEFAULT_WEBP_QUALITY);
    // Safari may silently return a PNG blob when asked for WebP: verify the real type.
    if (webp && webp.type === 'image/webp') {
      candidate = webp;
    } else {
      const opaque = !canvasHasTransparency(ctx, targetWidth, targetHeight, mimeType);
      if (opaque) {
        const jpeg = await canvasToBlob(canvas, 'image/jpeg', JPEG_QUALITY);
        if (jpeg && jpeg.type === 'image/jpeg') candidate = jpeg;
      } else {
        const png = await canvasToBlob(canvas, 'image/png');
        if (png && png.type === 'image/png') candidate = png;
      }
    }

    if (!candidate || candidate.size === 0 || candidate.size > file.size * MAX_ACCEPTABLE_SIZE_RATIO) {
      return originalResult(file, originalName);
    }

    const outMimeType = (candidate.type || 'application/octet-stream').toLowerCase();
    return {
      blob: candidate,
      fileName: withMimeExtension(originalName, outMimeType),
      mimeType: outMimeType,
      originalSize: file.size,
      finalSize: candidate.size,
      compressed: true,
    };
  } catch {
    return originalResult(file, originalName);
  } finally {
    decoded?.release();
  }
}
