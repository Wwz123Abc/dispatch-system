import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';

export interface ActionDialogField {
  key: string;
  label: string;
  type: 'text' | 'number' | 'textarea' | 'select' | 'date';
  required?: boolean;
  placeholder?: string;
  defaultValue?: string;
  options?: { value: string; label: string }[];
  min?: number;
  max?: number;
  step?: number | 'any';
}

export interface ActionDialogConfig {
  title: string;
  description?: string;
  confirmText?: string;
  cancelText?: string;
  tone?: 'indigo' | 'rose' | 'emerald';
  fields?: ActionDialogField[];
  onConfirm: (values: Record<string, string>) => Promise<void> | void;
}

interface ActionDialogProps {
  config: ActionDialogConfig | null;
  onClose: () => void;
}

export const ActionDialog: React.FC<ActionDialogProps> = ({ config, onClose }) => {
  const [values, setValues] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [errMsg, setErrMsg] = useState('');

  useEffect(() => {
    if (!config) return;
    const init: Record<string, string> = {};
    for (const f of config.fields || []) {
      init[f.key] = f.defaultValue ?? (f.options?.[0]?.value ?? '');
    }
    setValues(init);
    setSubmitting(false);
    setErrMsg('');
  }, [config]);

  useEffect(() => {
    if (!config) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [config, submitting, onClose]);

  if (!config) return null;

  const btnCls =
    config.tone === 'rose'
      ? 'bg-rose-600 hover:bg-rose-700'
      : config.tone === 'emerald'
      ? 'bg-emerald-600 hover:bg-emerald-700'
      : 'bg-indigo-600 hover:bg-indigo-700';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setErrMsg('');
    try {
      await config.onConfirm(values);
      onClose();
    } catch (err: any) {
      setErrMsg(err?.message || '操作失败，请稍后重试');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="m-0! fixed inset-0 z-[70] bg-slate-900/50 flex items-center justify-center p-4"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div
        className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto p-4 sm:p-6 space-y-4 text-sm"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="font-semibold text-slate-900 text-base">{config.title}</h3>
            {config.description && (
              <p className="text-xs text-slate-500 mt-1 leading-relaxed">{config.description}</p>
            )}
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="text-slate-400 hover:text-slate-600 cursor-pointer shrink-0 disabled:opacity-40"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3">
          {(config.fields || []).map((f) => (
            <div key={f.key}>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                {f.label}
                {f.required && ' *'}
              </label>
              {f.type === 'textarea' ? (
                <textarea
                  required={f.required}
                  rows={3}
                  value={values[f.key] ?? ''}
                  onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
                  placeholder={f.placeholder}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
                />
              ) : f.type === 'select' ? (
                <select
                  required={f.required}
                  value={values[f.key] ?? ''}
                  onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white"
                >
                  {(f.options || []).map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type={f.type}
                  required={f.required}
                  min={f.min}
                  max={f.max}
                  step={f.step}
                  value={values[f.key] ?? ''}
                  onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
                  placeholder={f.placeholder}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
                />
              )}
            </div>
          ))}

          {errMsg && (
            <div className="px-3 py-2 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-xs">
              {errMsg}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="px-4 py-2 text-xs text-slate-600 hover:bg-slate-100 rounded-lg cursor-pointer disabled:opacity-40"
            >
              {config.cancelText || '取消'}
            </button>
            <button
              type="submit"
              disabled={submitting}
              className={`px-4 py-2 text-xs text-white font-medium rounded-lg cursor-pointer disabled:opacity-60 ${btnCls}`}
            >
              {submitting ? '处理中...' : config.confirmText || '确认'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
