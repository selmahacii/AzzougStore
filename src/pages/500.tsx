import type { PageConfig } from 'next';

/**
 * Served when a page that was never cached fails to render (backend down).
 * App Router error boundaries do not cover that case.
 *
 * Shipped without the Next.js client runtime: on a rewritten URL (/lp/...) the
 * Pages Router keeps re-requesting the failed route and reloads in a loop. The
 * small script below reloads landing pages instead: every 4 s, 6 times at most.
 */
export const config: PageConfig = { unstable_runtimeJS: false };

const RELOAD_SCRIPT = `
document.getElementById('retry').onclick = function () { location.reload(); };
if (location.pathname.indexOf('/lp/') === 0) {
  try {
    var key = 'azg_lp_retries', path = location.pathname;
    var saved = JSON.parse(sessionStorage.getItem(key) || '{}');
    var count = saved.path === path && Date.now() - saved.ts < 60000 ? saved.count : 0;
    if (count < 6) {
      sessionStorage.setItem(key, JSON.stringify({ path: path, count: count + 1, ts: Date.now() }));
      setTimeout(function () { location.reload(); }, 4000);
    }
  } catch (e) {}
}`;

export default function Custom500() {
  return (
    <div
      dir="rtl"
      style={{
        minHeight: '95vh', display: 'flex', flexDirection: 'column', alignItems: 'center',
        justifyContent: 'center', gap: 20, padding: 24, textAlign: 'center',
        color: '#0f172a', fontFamily: 'system-ui, sans-serif',
      }}
    >
      <div>
        <p style={{ fontSize: 18, fontWeight: 800, margin: 0 }}>الصفحة غير متاحة مؤقتا، يرجى الانتظار قليلا</p>
        <p dir="ltr" style={{ fontSize: 14, color: '#64748b', margin: '6px 0 0' }}>
          Page momentanément indisponible, réessayez dans un instant.
        </p>
      </div>
      <button
        id="retry"
        type="button"
        style={{
          border: 0, borderRadius: 999, background: '#0f172a', color: '#fff',
          padding: '14px 28px', fontSize: 15, fontWeight: 800, cursor: 'pointer',
        }}
      >
        إعادة المحاولة
      </button>
      <script dangerouslySetInnerHTML={{ __html: RELOAD_SCRIPT }} />
    </div>
  );
}
