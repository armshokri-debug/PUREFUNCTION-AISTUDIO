import React, { useState } from 'react';
import { AlertCircle, AlertTriangle, Loader2, X } from 'lucide-react';
import { deleteAccountRemote } from '../cloud/deleteAccount';
import { useDialog } from '../lib/useDialog';

/**
 * In-app account deletion entry point (Apple Guideline 5.1.1(v)).
 * Shown only for signed-in cloud accounts; on success the caller signs out.
 */
export const DeleteAccountButton: React.FC<{ onDeleted: () => Promise<void> }> = ({ onDeleted }) => {
  const [open, setOpen] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canDelete = confirmText.trim().toUpperCase() === 'DELETE';

  const dialogRef = useDialog(() => { if (!deleting) { setOpen(false); setConfirmText(''); setError(null); } }, !deleting, open);
  const close = () => {
    if (deleting) return;
    setOpen(false);
    setConfirmText('');
    setError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canDelete || deleting) return;
    setDeleting(true);
    setError(null);
    try {
      const result = await deleteAccountRemote();
      if (!result.ok) {
        setError(result.error);
        return;
      }
      await onDeleted();
    } catch {
      setError('Something went wrong. Check your connection and try again.');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="min-h-[44px] px-2 rounded-lg text-xs font-semibold text-red-700 hover:bg-red-50 cursor-pointer"
      >
        Delete Account
      </button>
      {open && (
        <div
          className="pf-sheet-overlay fixed inset-0 z-50 bg-black/40 backdrop-blur-[1px] flex items-end sm:items-center justify-center sm:p-4"
          onClick={close}
        >
          <div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-account-title"
            className="bg-white w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl p-5 sm:p-6 shadow-xl border border-gray-100 pf-bottom-sheet pb-[max(1.25rem,env(safe-area-inset-bottom))]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 mb-4">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-red-50 text-red-600 flex items-center justify-center shrink-0">
                  <AlertTriangle className="w-5 h-5" />
                </div>
                <h2 id="delete-account-title" className="text-lg font-bold text-[#111827]">
                  Delete Account Permanently
                </h2>
              </div>
              <button
                type="button"
                disabled={deleting}
                onClick={close}
                aria-label="Close"
                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-gray-400 hover:text-[#111827] hover:bg-gray-100 cursor-pointer shrink-0 disabled:opacity-40"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-sm text-gray-600 leading-relaxed mb-5">
              This permanently deletes your Pure Function account and your data — profile, workouts,
              assessments, messages, and stored files. This cannot be undone and you will be signed out.
            </p>
            <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
              <div>
                <label htmlFor="confirm-delete-account" className="block text-xs font-medium text-gray-600 mb-1.5">
                  Type <span className="font-semibold text-[#111827]">DELETE</span> to confirm
                </label>
                <input
                  id="confirm-delete-account"
                  type="text"
                  value={confirmText}
                  disabled={deleting}
                  autoComplete="off"
                  onChange={(e) => {
                    setConfirmText(e.target.value);
                    if (error) setError(null);
                  }}
                  className="w-full min-h-[44px] rounded-xl border border-gray-200 px-3 text-base text-[#111827] outline-none focus:border-red-400"
                />
              </div>
              {error && (
                <p role="alert" className="flex items-start gap-2 text-sm text-red-700">
                  <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                  <span className="min-w-0">{error}</span>
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={deleting}
                  onClick={close}
                  className="min-h-[44px] px-4 rounded-xl border border-gray-200 bg-white text-[#111827] font-semibold text-sm cursor-pointer disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={!canDelete || deleting}
                  className="min-h-[44px] px-4 rounded-xl bg-red-600 text-white font-semibold text-sm cursor-pointer disabled:opacity-50 inline-flex items-center gap-2"
                >
                  {deleting && <Loader2 className="w-4 h-4 animate-spin" />}
                  {deleting ? 'Deleting…' : 'Delete my account'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
};
