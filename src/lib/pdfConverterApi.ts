import axios from 'axios'

/** ZIP PDF → JPG — API client (server/routes/pdfConverter.js). */

export type PdfJobStatus = 'queued' | 'running' | 'done' | 'downloaded' | 'failed' | 'expired'

export interface PdfJob {
  id: string
  status: PdfJobStatus
  fileName: string
  outputName: string
  progress: { done: number; total: number; pages: number }
  result: {
    files: number
    pdfs: number
    converted: number
    pages: number
    failed: Array<{ name: string; reason: 'password' | 'damaged' }>
    bytes: number
  } | null
  error: { message: string; code: string } | null
  expiresAt: string | null
}

export async function getPdfConverter(): Promise<{ maxUploadBytes: number; job: PdfJob | null }> {
  return (await axios.get('/api/pdf-converter')).data
}

/** Sends the ZIP as the raw body (no base64, no multipart). */
export async function startPdfJob(file: File, locale: string, onProgress: (pct: number) => void, signal: AbortSignal): Promise<PdfJob> {
  const { data } = await axios.post('/api/pdf-converter/jobs', file, {
    params: { name: file.name, locale },
    headers: { 'Content-Type': 'application/zip' },
    signal,
    onUploadProgress: (e) => onProgress(e.total ? Math.round((e.loaded / e.total) * 100) : 0),
  })
  return data.job
}

export async function getPdfJob(id: string): Promise<PdfJob> {
  return (await axios.get(`/api/pdf-converter/jobs/${id}`)).data.job
}

export async function discardPdfJob(id: string): Promise<void> {
  await axios.delete(`/api/pdf-converter/jobs/${id}`)
}

/** The browser streams the file to disk itself, so a large ZIP never sits in page memory. */
export function downloadPdfJob(job: PdfJob): void {
  const a = document.createElement('a')
  a.href = `/api/pdf-converter/jobs/${job.id}/download`
  a.download = job.outputName
  document.body.appendChild(a)
  a.click()
  a.remove()
}
