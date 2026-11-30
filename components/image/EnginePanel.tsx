'use client';

// Hộp thoại "Engine" của tab Ảnh: máy này chạy bằng gì (GPU / CPU), cài engine,
// bật / tắt, và tải từng gói model. Chỉ hiển thị + gọi API — trạng thái thật nằm
// ở server (lib/imageEngine.ts) nên đóng hộp thoại không dừng việc cài / tải.

import { useEffect, useRef, useState } from 'react';
import { fmtBytes, type EngineView, type PackView } from '@/lib/image';
import { imageApi } from '@/lib/imageClient';

const PHASE_LABEL: Record<EngineView['phase'], string> = {
  absent: 'Chưa cài', installing: 'Đang cài…', stopped: 'Đang tắt', starting: 'Đang khởi động…', running: 'Đang chạy', error: 'Lỗi',
};

function Pack({ p, canDownload, act }: { p: PackView; canDownload: boolean; act: (what: 'download' | 'cancel', id: string) => void }) {
  const dl = p.download;
  const pct = dl ? Math.min(100, (dl.done / Math.max(1, dl.total)) * 100) : 0;
  return (
    <li className={`ie-pack${p.locked ? ' locked' : ''}`}>
      <div className="ie-pack-head">
        <div className="ie-pack-title">
          <strong>{p.label}</strong>
          <span className="ie-pack-size">{fmtBytes(p.bytes)}</span>
          {p.ready && <span className="ie-tag ok">Đã có</span>}
          {p.locked && <span className="ie-tag">Không dùng được trên máy này</span>}
        </div>
        {!p.ready && !p.locked && (dl
          ? <button className="ghost sm" onClick={() => act('cancel', p.id)}>Tạm dừng</button>
          : <button className="ie-cta" disabled={!canDownload} onClick={() => act('download', p.id)}>{p.error ? 'Tải tiếp' : 'Tải về'}</button>)}
      </div>
      <p className="ie-pack-desc">{p.desc}</p>
      {p.locked && <p className="ie-pack-desc ie-warn">{p.locked}</p>}
      {dl && (
        <div className="ie-pack-dl" role="status">
          <div className="ie-bar"><i style={{ width: `${pct}%` }} /></div>
          <span>{fmtBytes(dl.done)} / {fmtBytes(dl.total)} · {dl.bytesPerSec > 0 ? `${fmtBytes(dl.bytesPerSec)}/s` : '…'} · {dl.file}</span>
        </div>
      )}
      {p.error && !dl && <p className="ie-pack-desc ie-err" role="alert">{p.error}</p>}
      <details className="ie-pack-models">
        <summary>{p.models.length} model</summary>
        <ul>
          {p.models.map((m) => (
            <li key={m.label}><span>{m.have ? '✓' : '·'} {m.label}</span><span>{fmtBytes(m.bytes)} · {m.license}</span></li>
          ))}
        </ul>
      </details>
    </li>
  );
}

export default function EnginePanel({ engine, onEngine, onClose }: {
  engine: EngineView | null;
  onEngine: (e: EngineView) => void;
  onClose: () => void;
}) {
  const [err, setErr] = useState<string | null>(null);
  const [showLog, setShowLog] = useState(false);
  const logRef = useRef<HTMLPreElement | null>(null);
  const installing = engine?.phase === 'installing';

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [engine?.log.length, showLog, installing]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const call = (fn: () => Promise<EngineView>) => {
    setErr(null);
    fn().then(onEngine).catch((e: Error) => setErr(e.message));
  };

  const installed = !!engine && engine.phase !== 'absent' && !(engine.phase === 'error' && !engine.tag);
  return (
    <div className="ie-modal-back" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="ie-modal" role="dialog" aria-label="Engine chỉnh ảnh">
        <header className="ie-modal-head">
          <h3>Engine chỉnh ảnh</h3>
          <button className="ghost sm" onClick={onClose} aria-label="Đóng">✕</button>
        </header>
        {!engine ? <p className="ie-muted">Đang đọc trạng thái…</p> : (
          <div className="ie-modal-body">
            <section className="ie-eng-top">
              <div>
                <div className="ie-eng-line">
                  <span className={`ie-dot ${engine.phase}`} aria-hidden />
                  <strong>{PHASE_LABEL[engine.phase]}</strong>
                  {engine.tag && <span className="ie-muted">ComfyUI {engine.tag}</span>}
                </div>
                <p className="ie-muted">
                  {engine.device === 'cuda' && engine.gpu
                    ? `Chạy bằng GPU: ${engine.gpu.name} · ${(engine.gpu.vramMb / 1024).toFixed(0)} GB VRAM.`
                    : engine.gpu
                      ? `Máy có ${engine.gpu.name} nhưng engine đang cài bản CPU — cài lại để dùng GPU.`
                      : 'Chạy bằng CPU (máy không có GPU NVIDIA): công cụ nhẹ vẫn dùng được, chậm hơn; công cụ nặng bị khoá.'}
                </p>
                {installed && <p className="ie-muted">Engine chỉ bật khi một công cụ AI được dùng, và tự tắt sau {engine.idleStopMin} phút rảnh.</p>}
              </div>
              <div className="ie-eng-actions">
                {!installed && !installing && <button className="ie-cta" onClick={() => call(() => imageApi.engine('install'))}>Cài engine</button>}
                {installed && engine.phase === 'running' && <button className="ghost sm" disabled={engine.busy} onClick={() => call(() => imageApi.engine('stop'))}>Tắt engine</button>}
                {installed && (engine.phase === 'stopped' || engine.phase === 'error') && (
                  <button className="ghost sm" onClick={() => call(() => imageApi.engine('start'))}>Bật thử</button>
                )}
                {installed && engine.phase !== 'running' && engine.phase !== 'starting' && !installing && (
                  <button className="ghost sm" onClick={() => call(() => imageApi.engine('install'))} title="Chạy lại trình cài: dò lại GPU, cài đúng bản torch">Cài lại</button>
                )}
              </div>
            </section>
            {!installed && !installing && (
              <p className="ie-note">
                Lần đầu cần tải ComfyUI và thư viện Python (khoảng {engine.gpu ? '4' : '1,5'} GB, mất 5–15 phút tuỳ mạng).
                Mọi thứ nằm trong <code>data/comfyui</code> của DevBox, không cài gì vào hệ thống.
              </p>
            )}
            {(engine.error || err) && <p className="ie-err" role="alert">{err ?? engine.error}</p>}

            {installed && (
              <section>
                <h4 className="ie-h4">Gói model</h4>
                <ul className="ie-packs">
                  {engine.packs.map((p) => (
                    <Pack key={p.id} p={p} canDownload={!installing} act={(what, id) => call(() => imageApi.pack(what, id))} />
                  ))}
                </ul>
              </section>
            )}

            {engine.log.length > 0 && (
              <section>
                <button className="ie-link" onClick={() => setShowLog((v) => !v)}>{showLog || installing ? '▾' : '▸'} Nhật ký ({engine.log.length} dòng)</button>
                {(showLog || installing) && <pre className="ie-log" ref={logRef}>{engine.log.join('\n')}</pre>}
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
