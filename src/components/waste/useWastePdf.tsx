import { useState, type ReactNode } from 'react';
import { getWasteReport, issueWasteVideoLinks, signWasteMediaUrls, type WasteReportDetail } from '../../repository/wasteReportsRepository';
import { generateWasteReportPdf, prepareWasteReportPdf, singleLineAddress, wasteReportPdfFileName, type PreparedWastePdf } from '../../lib/wasteReportPdf';
import { saveClientReportPdf } from '../../lib/clientReportDownload';
import { ClientVideoLinkError } from '../../lib/clientVideoLinks';
import { ReportViewerDialog } from '../buildings/BuildingReportsPanel';
import SkippedPhotosDialog from '../reports/SkippedPhotosDialog';

/** Why a PDF could not be made, in plain words. */
function pdfError(err: unknown): string {
  if (err instanceof ClientVideoLinkError) return err.message;
  const message = err instanceof Error ? err.message : '';
  return message ? `The PDF could not be made: ${message}` : 'The PDF could not be made. Try again.';
}

/**
 * View PDF / Download PDF for a waste report - the same steps on Waste reports and in Records. `start` takes the loaded report,
 * or just its id (it is then loaded first). Returns the action, its busy/error state per report, and the dialogs to render
 * (skipped-photos warning and the PDF viewer).
 */
export function useWastePdf(): {
  start: (report: WasteReportDetail | string, mode: 'view' | 'download') => Promise<void>;
  busyReportId: string | null;
  errors: Record<string, string>;
  clearError: (reportId: string) => void;
  dialogs: ReactNode;
} {
  const [busyReportId, setBusyReportId] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [viewer, setViewer] = useState<{ blob: Blob; fileName: string; title: string } | null>(null);
  const [skipped, setSkipped] = useState<{ prepared: PreparedWastePdf; report: WasteReportDetail; mode: 'view' | 'download' } | null>(null);

  const setError = (reportId: string, message: string) => setErrors((e) => ({ ...e, [reportId]: message }));
  const clearError = (reportId: string) => setError(reportId, '');

  const finish = async (prepared: PreparedWastePdf, report: WasteReportDetail, mode: 'view' | 'download') => {
    const blob = await generateWasteReportPdf(report, prepared);
    const fileName = wasteReportPdfFileName(report);
    if (mode === 'download') saveClientReportPdf(blob, fileName);
    else setViewer({ blob, fileName, title: singleLineAddress(report.address) });
  };

  const start = async (reportOrId: WasteReportDetail | string, mode: 'view' | 'download') => {
    const id = typeof reportOrId === 'string' ? reportOrId : reportOrId.id;
    clearError(id);
    setBusyReportId(id);
    try {
      const report = typeof reportOrId === 'string' ? await getWasteReport(reportOrId) : reportOrId;
      if (!report) throw new Error('This report wasn’t found.');
      const prepared = await prepareWasteReportPdf(report, { signUrls: (paths) => signWasteMediaUrls(paths, 600), requestLinks: () => issueWasteVideoLinks(report.id) });
      if (prepared.skippedPhotos > 0) setSkipped({ prepared, report, mode });
      else await finish(prepared, report, mode);
    } catch (err) {
      setError(id, pdfError(err));
    } finally {
      setBusyReportId(null);
    }
  };

  const dialogs = (
    <>
      {skipped && (
        <SkippedPhotosDialog
          count={skipped.prepared.skippedPhotos}
          action={skipped.mode}
          onCancel={() => setSkipped(null)}
          onContinue={() => {
            const s = skipped;
            setSkipped(null);
            void finish(s.prepared, s.report, s.mode).catch((err: unknown) => setError(s.report.id, pdfError(err)));
          }}
        />
      )}
      {viewer && (
        <ReportViewerDialog label="Waste report" title={viewer.title} blob={viewer.blob} onDownload={() => saveClientReportPdf(viewer.blob, viewer.fileName)} onClose={() => setViewer(null)} />
      )}
    </>
  );

  return { start, busyReportId, errors, clearError, dialogs };
}
