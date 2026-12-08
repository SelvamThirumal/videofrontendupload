import axios from 'axios';

/**
 * Resolves and normalizes the backend API base URL.
 * Supports:
 * - Localhost dev server (Vite proxy fallback when empty)
 * - Explicit VITE_API_URL from .env / .env.production / Vercel
 * - Automatically strips trailing slashes and appends /api if omitted.
 */
function getApiBaseUrl() {
  const envUrl = import.meta.env.VITE_API_URL;
  if (!envUrl || envUrl.trim() === '') {
    return '/api';
  }

  let cleanUrl = envUrl.trim().replace(/\/+$/, '');
  if (!cleanUrl.endsWith('/api')) {
    cleanUrl = `${cleanUrl}/api`;
  }
  return cleanUrl;
}

const API_BASE = getApiBaseUrl();

/**
 * Resolves a backend-relative URL (e.g. /api/tools/download/...) against VITE_API_URL
 * so downloads work properly on cross-origin Vercel -> Render deployments.
 */
export function resolveApiUrl(pathOrUrl) {
  if (!pathOrUrl) return pathOrUrl;
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
  if (/^https?:\/\//i.test(API_BASE)) {
    try {
      const origin = new URL(API_BASE).origin;
      return `${origin}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;
    } catch (_) {}
  }
  return pathOrUrl;
}

function normalizeDownloadUrls(data) {
  if (!data || typeof data !== 'object') return data;
  if (data.download?.downloadUrl) {
    data.download.downloadUrl = resolveApiUrl(data.download.downloadUrl);
  }
  if (data.downloadUrl) {
    data.downloadUrl = resolveApiUrl(data.downloadUrl);
  }
  if (data.zipDownload?.downloadUrl) {
    data.zipDownload.downloadUrl = resolveApiUrl(data.zipDownload.downloadUrl);
  }
  if (data.singleDownload?.downloadUrl) {
    data.singleDownload.downloadUrl = resolveApiUrl(data.singleDownload.downloadUrl);
  }
  if (data.singlePhoto?.downloadUrl) {
    data.singlePhoto.downloadUrl = resolveApiUrl(data.singlePhoto.downloadUrl);
  }
  if (data.a4SheetJpg?.downloadUrl) {
    data.a4SheetJpg.downloadUrl = resolveApiUrl(data.a4SheetJpg.downloadUrl);
  }
  if (data.a4SheetPdf?.downloadUrl) {
    data.a4SheetPdf.downloadUrl = resolveApiUrl(data.a4SheetPdf.downloadUrl);
  }
  if (Array.isArray(data.results)) {
    data.results = data.results.map((r) =>
      r?.downloadUrl ? { ...r, downloadUrl: resolveApiUrl(r.downloadUrl) } : r
    );
  }
  if (Array.isArray(data.files)) {
    data.files = data.files.map((f) =>
      f?.downloadUrl ? { ...f, downloadUrl: resolveApiUrl(f.downloadUrl) } : f
    );
  }
  return data;
}

const apiClient = axios.create({
  baseURL: API_BASE,
  headers: {
    'Accept': 'application/json'
  }
});

const SUB_BATCH_MAX_BYTES = 20 * 1024 * 1024; // 20 MB per multi-file request
const SUB_BATCH_MAX_FILES = 5;
const CHUNK_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB per chunk for large files

function generateBatchId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `batch_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

async function wakeBackend(cancelSignal) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (cancelSignal?.aborted) return;
    try {
      await apiClient.get('/health', { timeout: 30000, signal: cancelSignal });
      return;
    } catch (err) {
      if (cancelSignal?.aborted || err.name === 'CanceledError') throw err;
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
  }
}

async function postWithRetry(fn, cancelSignal, maxRetries = 2) {
  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (cancelSignal?.aborted) throw lastErr || new Error('Upload cancelled');
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const isTransient = !err.response && err.code !== 'ERR_CANCELED' && err.name !== 'CanceledError';
      if (!isTransient || attempt === maxRetries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
  throw lastErr;
}

export const api = {
  /**
   * Uploads multiple video files with folder paths, automatic Render wake-up,
   * sub-batching, and chunked streaming for large files to prevent ERR_CONNECTION_RESET.
   */
  async uploadBatch({ files, relativePaths, batchId, onUploadProgress, cancelSignal }) {
    const activeBatchId = batchId || generateBatchId();
    const totalBytes = files.reduce((acc, f) => acc + (f.size || 0), 0);
    let completedBytes = 0;
    let lastResponse = null;

    // Wake backend first (prevents Render cold-start connection reset during big uploads)
    await wakeBackend(cancelSignal);

    const smallFiles = [];
    const largeFiles = [];
    for (const file of files) {
      if ((file.size || 0) > SUB_BATCH_MAX_BYTES) {
        largeFiles.push(file);
      } else {
        smallFiles.push(file);
      }
    }

    // 1. Group small/medium files into <=20MB / <=5-file sub-batches
    const subBatches = [];
    let currentGroup = [];
    let currentBytes = 0;
    for (const file of smallFiles) {
      const fSize = file.size || 0;
      if (
        currentGroup.length > 0 &&
        (currentGroup.length >= SUB_BATCH_MAX_FILES || currentBytes + fSize > SUB_BATCH_MAX_BYTES)
      ) {
        subBatches.push(currentGroup);
        currentGroup = [];
        currentBytes = 0;
      }
      currentGroup.push(file);
      currentBytes += fSize;
    }
    if (currentGroup.length > 0) {
      subBatches.push(currentGroup);
    }

    for (const group of subBatches) {
      const groupBytes = group.reduce((acc, f) => acc + (f.size || 0), 0);
      const groupRelPaths = {};
      if (relativePaths) {
        for (const f of group) {
          if (relativePaths[f.name]) {
            groupRelPaths[f.name] = relativePaths[f.name];
          }
        }
      }

      const data = await postWithRetry(async () => {
        const formData = new FormData();
        formData.append('batchId', activeBatchId);
        if (Object.keys(groupRelPaths).length > 0) {
          formData.append('relativePaths', JSON.stringify(groupRelPaths));
        }
        for (const file of group) {
          formData.append('videos', file, file.name);
        }

        const response = await apiClient.post('/batches', formData, {
          headers: {
            'X-Batch-Id': activeBatchId
          },
          onUploadProgress: (progressEvent) => {
            if (onUploadProgress && totalBytes > 0) {
              const inFlight = Math.min(groupBytes, progressEvent.loaded || 0);
              const overallLoaded = Math.min(totalBytes, completedBytes + inFlight);
              const percent = Math.min(99, Math.round((overallLoaded * 100) / totalBytes));
              onUploadProgress(percent, overallLoaded, totalBytes);
            }
          },
          signal: cancelSignal
        });
        return response.data;
      }, cancelSignal);

      completedBytes += groupBytes;
      lastResponse = data;
    }

    // 2. Upload any large file (>20MB) in 10MB chunks
    for (let fIdx = 0; fIdx < largeFiles.length; fIdx++) {
      const file = largeFiles[fIdx];
      const fileSize = file.size || 0;
      const totalChunks = Math.max(1, Math.ceil(fileSize / CHUNK_SIZE_BYTES));
      const fileIdKey = `${Date.now()}_${fIdx}_${Math.random().toString(36).slice(2, 8)}`;
      const relPath = (relativePaths && relativePaths[file.name]) || file.name;

      for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
        const start = chunkIndex * CHUNK_SIZE_BYTES;
        const end = Math.min(fileSize, start + CHUNK_SIZE_BYTES);
        const blob = file.slice(start, end);
        const chunkBytes = end - start;

        const data = await postWithRetry(async () => {
          const formData = new FormData();
          formData.append('batchId', activeBatchId);
          formData.append('originalName', file.name);
          formData.append('relativePath', relPath);
          formData.append('fileIdKey', fileIdKey);
          formData.append('chunkIndex', String(chunkIndex));
          formData.append('totalChunks', String(totalChunks));
          formData.append('chunk', blob, `${file.name}.part_${chunkIndex}`);

          const response = await apiClient.post('/batches/chunk', formData, {
            headers: {
              'X-Batch-Id': activeBatchId
            },
            onUploadProgress: (progressEvent) => {
              if (onUploadProgress && totalBytes > 0) {
                const inFlight = Math.min(chunkBytes, progressEvent.loaded || 0);
                const overallLoaded = Math.min(totalBytes, completedBytes + inFlight);
                const percent = Math.min(99, Math.round((overallLoaded * 100) / totalBytes));
                onUploadProgress(percent, overallLoaded, totalBytes);
              }
            },
            signal: cancelSignal
          });
          return response.data;
        }, cancelSignal);

        completedBytes += chunkBytes;
        if (data?.assembled) {
          lastResponse = data;
        }
      }
    }

    if (onUploadProgress) {
      onUploadProgress(100, totalBytes, totalBytes);
    }

    return lastResponse;
  },

  /**
   * Fetches batch status.
   */
  async getBatch(batchId) {
    const response = await apiClient.get(`/batches/${batchId}`);
    return response.data;
  },

  /**
   * Fetches detected series groups.
   */
  async getBatchGroups(batchId) {
    const response = await apiClient.get(`/batches/${batchId}/groups`);
    return response.data;
  },

  /**
   * Saves manual user adjustments to series and parts.
   */
  async updateBatchGroups(batchId, { groups, unrecognized }) {
    const response = await apiClient.put(`/batches/${batchId}/groups`, {
      groups,
      unrecognized
    });
    return response.data;
  },

  /**
   * Starts the merge process for a batch.
   */
  async startMerge(batchId, seriesConfigs) {
    const response = await apiClient.post(`/batches/${batchId}/merge`, {
      seriesConfigs
    });
    return response.data;
  },

  /**
   * Fetches live progress for a batch.
   */
  async getProgress(batchId) {
    const response = await apiClient.get(`/batches/${batchId}/progress`);
    return response.data;
  },

  /**
   * Fetches final results.
   */
  async getResults(batchId) {
    const response = await apiClient.get(`/batches/${batchId}/results`);
    return response.data;
  },

  /**
   * Cancels and deletes a batch.
   */
  async deleteBatch(batchId) {
    const response = await apiClient.delete(`/batches/${batchId}`);
    return response.data;
  },

  /**
   * Generates download URL for single output.
   */
  getDownloadUrl(batchId, jobId) {
    return `${API_BASE}/batches/${batchId}/download/${jobId}`;
  },

  /**
   * Generates download URL for all outputs as ZIP.
   */
  getDownloadAllZipUrl(batchId) {
    return `${API_BASE}/batches/${batchId}/download-all`;
  },

  // ==========================================
  // New All-in-One File Utility Tools APIs
  // ==========================================

  /**
   * 1. Reduce image size
   */
  async reduceImageSize({ files, quality, targetSizeKB, maxWidth, maxHeight, format, onUploadProgress, cancelSignal }) {
    const formData = new FormData();
    for (const f of files) formData.append('images', f);
    if (quality) formData.append('quality', quality);
    if (targetSizeKB) formData.append('targetSizeKB', targetSizeKB);
    if (maxWidth) formData.append('maxWidth', maxWidth);
    if (maxHeight) formData.append('maxHeight', maxHeight);
    if (format) formData.append('format', format);

    const res = await apiClient.post('/tools/image-reducer', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      onUploadProgress,
      signal: cancelSignal
    });
    return normalizeDownloadUrls(res.data);
  },

  /**
   * 2. Passport photo generator
   */
  async generatePassportPhoto({ file, presetKey, customWidth, customHeight, bgColorKey, copiesOnA4, onUploadProgress, cancelSignal }) {
    const formData = new FormData();
    formData.append('photo', file);
    if (presetKey) formData.append('presetKey', presetKey);
    if (customWidth) formData.append('customWidth', customWidth);
    if (customHeight) formData.append('customHeight', customHeight);
    if (bgColorKey) formData.append('bgColorKey', bgColorKey);
    if (copiesOnA4) formData.append('copiesOnA4', copiesOnA4);

    const res = await apiClient.post('/tools/passport-photo', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      onUploadProgress,
      signal: cancelSignal
    });
    return normalizeDownloadUrls(res.data);
  },

  /**
   * 3. PDF to Word converter
   */
  async convertPdfToWord({ file, enableOcr, onUploadProgress, cancelSignal }) {
    const formData = new FormData();
    formData.append('pdf', file);
    if (enableOcr) formData.append('enableOcr', 'true');

    const res = await apiClient.post('/tools/pdf-to-word', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      onUploadProgress,
      signal: cancelSignal
    });
    return normalizeDownloadUrls(res.data);
  },

  /**
   * 4. Word to Excel converter
   */
  async convertWordToExcel({ file, onUploadProgress, cancelSignal }) {
    const formData = new FormData();
    formData.append('document', file);

    const res = await apiClient.post('/tools/word-to-excel', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      onUploadProgress,
      signal: cancelSignal
    });
    return normalizeDownloadUrls(res.data);
  },

  /**
   * 5. PDF to ZIP converter
   */
  async bundlePdfsToZip({ files, customZipName, onUploadProgress, cancelSignal }) {
    const formData = new FormData();
    for (const f of files) formData.append('pdfs', f);
    if (customZipName) formData.append('customZipName', customZipName);

    const res = await apiClient.post('/tools/pdf-to-zip', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      onUploadProgress,
      signal: cancelSignal
    });
    return normalizeDownloadUrls(res.data);
  },

  /**
   * 6. ZIP Extractor
   */
  async extractZip({ file, onUploadProgress, cancelSignal }) {
    const formData = new FormData();
    formData.append('zipFile', file);

    const res = await apiClient.post('/tools/zip-extractor', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      onUploadProgress,
      signal: cancelSignal
    });
    return normalizeDownloadUrls(res.data);
  },

  /**
   * 7. Image Format Converter
   */
  async convertImageFormat({ files, targetFormat, quality, onUploadProgress, cancelSignal }) {
    const formData = new FormData();
    for (const f of files) formData.append('images', f);
    if (targetFormat) formData.append('targetFormat', targetFormat);
    if (quality) formData.append('quality', quality);

    const res = await apiClient.post('/tools/image-converter', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      onUploadProgress,
      signal: cancelSignal
    });
    return normalizeDownloadUrls(res.data);
  },

  /**
   * 8. Video to Image Converter
   */
  async extractVideoImages({ file, mode, timestamp, intervalSeconds, contactSheetCols, onUploadProgress, cancelSignal }) {
    const formData = new FormData();
    formData.append('video', file);
    if (mode) formData.append('mode', mode);
    if (timestamp) formData.append('timestamp', timestamp);
    if (intervalSeconds) formData.append('intervalSeconds', intervalSeconds);
    if (contactSheetCols) formData.append('contactSheetCols', contactSheetCols);

    const res = await apiClient.post('/tools/video-to-image', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      onUploadProgress,
      signal: cancelSignal
    });
    return normalizeDownloadUrls(res.data);
  },

  // ==========================================
  // AVINZ Creative Studio Endpoints
  // ==========================================

  /**
   * AI Background Noise Remover (Audio & Video)
   */
  async removeAudioNoise({ file, mode, customNoiseFloor, customVoiceBoost, highpassFreq, lowpassFreq, onUploadProgress, cancelSignal }) {
    const formData = new FormData();
    formData.append('media', file);
    if (mode) formData.append('mode', mode);
    if (customNoiseFloor !== undefined) formData.append('customNoiseFloor', customNoiseFloor);
    if (customVoiceBoost !== undefined) formData.append('customVoiceBoost', customVoiceBoost);
    if (highpassFreq !== undefined) formData.append('highpassFreq', highpassFreq);
    if (lowpassFreq !== undefined) formData.append('lowpassFreq', lowpassFreq);

    const res = await apiClient.post('/studio/noise-remover', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      onUploadProgress,
      signal: cancelSignal
    });
    return normalizeDownloadUrls(res.data);
  },

  /**
   * Audio Studio: Mix Multiple Audio Tracks
   */
  async mixAudioTracks({ audioFiles, tracksConfig, outputFormat, onUploadProgress, cancelSignal }) {
    const formData = new FormData();
    for (const f of audioFiles) {
      formData.append('audioTracks', f);
    }
    if (tracksConfig) {
      formData.append('tracksJson', JSON.stringify(tracksConfig));
    }
    if (outputFormat) {
      formData.append('outputFormat', outputFormat);
    }

    const res = await apiClient.post('/studio/audio/mix', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      onUploadProgress,
      signal: cancelSignal
    });
    return normalizeDownloadUrls(res.data);
  },

  /**
   * Audio Studio: Extract Audio from Video
   */
  async extractAudioFromVideo({ videoFile, format, onUploadProgress, cancelSignal }) {
    const formData = new FormData();
    formData.append('video', videoFile);
    if (format) formData.append('format', format);

    const res = await apiClient.post('/studio/audio/extract', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      onUploadProgress,
      signal: cancelSignal
    });
    return normalizeDownloadUrls(res.data);
  },

  /**
   * Video Editor Export Studio
   */
  async exportStudioVideo({ mediaFiles, timeline, resolution, aspectRatio, fps, format, videoBitrate, audioBitrate, onUploadProgress, cancelSignal }) {
    const formData = new FormData();
    for (const f of mediaFiles) {
      formData.append('mediaFiles', f);
    }
    if (timeline) {
      formData.append('timelineJson', JSON.stringify(timeline));
    }
    if (resolution) formData.append('resolution', resolution);
    if (aspectRatio) formData.append('aspectRatio', aspectRatio);
    if (fps) formData.append('fps', fps);
    if (format) formData.append('format', format);
    if (videoBitrate) formData.append('videoBitrate', videoBitrate);
    if (audioBitrate) formData.append('audioBitrate', audioBitrate);

    const res = await apiClient.post('/studio/video/export', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      onUploadProgress,
      signal: cancelSignal
    });
    return normalizeDownloadUrls(res.data);
  },

  /**
   * Immediate Privacy Purge of Session Files
   */
  async clearStudioSession(sessionId) {
    const res = await apiClient.delete(`/studio/clear-session/${sessionId}`);
    return res.data;
  },

  /**
   * Generates download URL for tool outputs
   */
  getToolDownloadUrl(token, fileName) {
    return `${API_BASE}/tools/download/${token}/${encodeURIComponent(fileName)}`;
  }
};

/**
 * Helper to format byte counts into human-readable strings.
 */
export function formatBytes(bytes, decimals = 1) {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

/**
 * Helper to format seconds into HH:MM:SS or MM:SS.
 */
export function formatDuration(seconds) {
  if (!seconds || isNaN(seconds) || seconds <= 0) return '00:00';
  const totalSecs = Math.round(seconds);
  const hrs = Math.floor(totalSecs / 3600);
  const mins = Math.floor((totalSecs % 3600) / 60);
  const secs = totalSecs % 60;

  if (hrs > 0) {
    return `${hrs.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}
