// Shown in the document's frame while its editor wakes. It holds the form
// OpenCloud posted, asks every second or so whether the editor is ready, and
// then posts the form again to the same address. Looks like the waiting page
// of the other apps (themes/mini.html).
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function renderOpening(fields: [string, string][], nonce: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="color-scheme" content="dark">
<title>Starting the editor…</title>
<style>
 body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f1216;
      font:15px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#e6e8eb}
 main{box-sizing:border-box;width:min(92vw,380px);background:#181c22;border:1px solid #262c35;border-radius:12px;
      padding:28px 26px 24px;box-shadow:0 10px 40px rgba(0,0,0,.45)}
 .top{display:flex;align-items:center;gap:14px}
 .spin{width:26px;height:26px;box-sizing:border-box;flex:none;border-radius:50%;border:3px solid #262c35;
       border-top-color:#3b82f6;animation:r 0.9s linear infinite}
 .failed .spin{animation:none;border-color:#7a2e2e;background:#3a1d1d}
 @keyframes r{to{transform:rotate(360deg)}}
 h1{margin:0;font-size:19px;font-weight:600}
 p{margin:14px 0 0;color:#9aa3ad;font-size:13px}
 #elapsed{font-variant-numeric:tabular-nums}
 button{margin-top:16px;padding:9px 14px;border:0;border-radius:8px;background:#3b82f6;color:#fff;font:inherit;cursor:pointer}
</style>
</head>
<body>
<main id="box">
 <div class="top"><div class="spin" aria-hidden="true"></div><h1 id="title">Starting the editor…</h1></div>
 <p role="status"><span id="text">It was asleep to save memory. Your document opens as soon as it is ready, usually in under half a minute.</span> <span id="elapsed"></span></p>
 <button id="again" type="button" hidden>Try again</button>
</main>
<form id="form" method="post">${fields.map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('')}</form>
<script nonce="${nonce}">
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var start = Date.now(), timer = null;
  // Not form.submit(): a field called "submit" would hide it.
  function open() { HTMLFormElement.prototype.submit.call($('form')); }
  function failed(text) {
    clearInterval(timer);
    $('box').className = 'failed';
    $('title').textContent = 'The editor did not start';
    $('text').textContent = text;
    $('elapsed').textContent = '';
    $('again').hidden = false;
  }
  $('again').onclick = open;
  timer = setInterval(function () {
    var s = Math.round((Date.now() - start) / 1000);
    $('elapsed').textContent = s >= 3 ? '(' + s + ' s so far)' : '';
  }, 1000);
  function ask() {
    fetch('/.idler/ready', { cache: 'no-store' }).then(function (r) {
      if (r.ok) return open();
      return r.text().then(next);
    }).catch(function () { next(''); });
  }
  function next(why) {
    if (Date.now() - start > 180000) return failed('It is taking longer than three minutes. ' + why);
    setTimeout(ask, 1200);
  }
  setTimeout(ask, 1200);
})();
</script>
</body>
</html>
`;
}
