"""Temporary private desktop and relay shared by both login services."""
import asyncio
from contextlib import contextmanager
import json
import os
from pathlib import Path
import socket
import subprocess
import threading
from collections import deque
import time
import urllib.request


def control(operation, payload=None, *, timeout=15):
    url=os.environ['CONTROL_URL'].rstrip('/')+'/api/session/'+os.environ['LOGIN_SESSION']+'/'+operation
    data=None if payload is None else json.dumps(payload).encode()
    req=urllib.request.Request(url,data=data,headers={'Content-Type':'application/json','User-Agent':'TikTokReviewControl/1.0','Authorization':'Bearer '+os.environ['CONTROL_TOKEN']},
                              method='GET' if operation=='poll' else 'POST')
    with urllib.request.urlopen(req,timeout=timeout) as r:
        body=r.read()
        return json.loads(body) if operation=='poll' else None

# Only return rectangles and keyboard types. Never return text, selectors, URLs,
# clipboard contents, or values. Coordinates are in the VNC framebuffer.
EDITABLE_AREAS = r"""() => {
  const result = [];
  const allowed = /^(?:tiktok\.com|bigseller\.com)$/;
  const onService = host => allowed.test(host) || /\.(?:tiktok|bigseller)\.com$/.test(host);
  if (location.protocol !== 'https:' || !onService(location.hostname) ||
      devicePixelRatio !== 1) return result;
  const left = screenX + Math.max(0, (outerWidth - innerWidth) / 2);
  const top = screenY + Math.max(0, outerHeight - innerHeight -
                                 Math.max(0, (outerWidth - innerWidth) / 2));
  const selector = 'input,textarea,[contenteditable=true],[contenteditable=plaintext-only]';
  const types = new Set(['text','password','email','tel','number','search','url']);
  function collect(doc, x, y, width, height, hasFocus, depth) {
    if (depth > 3 || result.length >= 32) return;
    for (const el of doc.querySelectorAll(selector)) {
      if (result.length >= 32) break;
      const type = el.tagName === 'INPUT' ? el.type : 'text';
      if (!types.has(type) || el.matches(':disabled,[readonly],[aria-disabled=true],[aria-readonly=true]') ||
          el.closest('[inert],[hidden],[aria-hidden=true]')) continue;
      const r = el.getBoundingClientRect(), css = doc.defaultView.getComputedStyle(el);
      const l=Math.max(0,r.left), t=Math.max(0,r.top), right=Math.min(width,r.right), bottom=Math.min(height,r.bottom);
      if (right-l<4||bottom-t<4||css.visibility!=='visible'||+css.opacity===0) continue;
      const hit = doc.elementFromPoint((l+right)/2,(t+bottom)/2);
      if (!hit || (hit!==el && !el.contains(hit))) continue;
      const mode = (el.getAttribute('inputmode')||'').toLowerCase();
      const kind = type === 'password' ? 'password' : el.getAttribute('autocomplete') === 'one-time-code' ?
        'otp' : ['numeric','decimal','tel','email','url','search'].includes(mode) ? mode :
        type === 'number' ? 'decimal' : type;
      if (mode === 'none') continue;
      const clipped = [Math.max(0,Math.round(x+l)),Math.max(0,Math.round(y+t)),
        Math.min(1440,Math.round(x+right)),Math.min(900,Math.round(y+bottom))];
      if (clipped[2] <= clipped[0] || clipped[3] <= clipped[1]) continue;
      result.push([...clipped,kind,hasFocus && doc.activeElement===el ? 1 : 0]);
    }
    for (const frame of doc.querySelectorAll('iframe')) {
      const r=frame.getBoundingClientRect();
      if(r.width<8||r.height<8||doc.elementFromPoint(r.left+r.width/2,r.top+r.height/2)!==frame)continue;
      try {
        const child=frame.contentDocument;
        if(child && onService(child.location.hostname))collect(child,x+r.left+frame.clientLeft,y+r.top+frame.clientTop,
          frame.clientWidth,frame.clientHeight,hasFocus && doc.activeElement===frame,depth+1);
      } catch {} // No cross-origin fields.
    }
  }
  collect(document,left,top,innerWidth,innerHeight,true,0);
  return result;
}"""


class SaveSignal:
    """Read manual/close save hints off the browser thread."""
    def __init__(self):
        self.opened = False
        self.request = threading.Event()
        self.stop = threading.Event()
        threading.Thread(target=self._run, daemon=True).start()

    def _run(self):
        while not self.stop.is_set():
            try:
                details = control('poll', timeout=2)
                self.opened = self.opened or bool(details.get('opened') or details.get('save'))
                if details.get('save'):
                    self.request.set()
            except OSError:
                pass
            self.stop.wait(.85 if self.opened else 1.5)

    def take(self):
        requested = self.request.is_set()
        if requested:
            self.request.clear()
        return requested

    def close(self):
        self.stop.set()


class FieldPublisher:
    """Send only changed field geometry without blocking the VNC/browser loop."""
    def __init__(self):
        self.last = None
        self.sent_at = 0
        self.pending = deque(maxlen=1)
        self.signal = threading.Event()
        self.stopped = False
        threading.Thread(target=self._run, daemon=True).start()

    def _run(self):
        while not self.stopped:
            self.signal.wait()
            self.signal.clear()
            if self.stopped:
                return
            if self.pending:
                fields = self.pending.pop()
                try:
                    control('field-map', {'fields': fields}, timeout=2)
                except (OSError, ValueError):
                    pass  # New maps or the next heartbeat supersede failed sends.

    def sample(self, context):
        fields = []
        pages = list(reversed(context.pages))
        if pages:
            active = pages[0]
            try:
                active = next((p for p in pages if p.evaluate('() => document.hasFocus()')), active)
                fields = active.evaluate(EDITABLE_AREAS)
            except Exception:
                pass  # A protected, closed, or navigating tab is not a typing target.
        if fields != self.last or time.monotonic() - self.sent_at >= 1.5:
            self.last, self.sent_at = fields, time.monotonic()
            self.pending.append(fields)
            self.signal.set()

    def wait(self, context, delay):
        end = time.monotonic() + delay
        while time.monotonic() < end:
            self.sample(context)
            time.sleep(max(0, min(.24, end-time.monotonic())))

    def close(self):
        self.stopped = True
        self.signal.set()


async def relay(stop):
    from websockets.asyncio.client import connect
    url=os.environ['CONTROL_URL'].replace('https://','wss://').rstrip('/')+'/api/session/'+os.environ['LOGIN_SESSION']+'/agent'
    while not stop.is_set():
        try:
            async with connect(url,additional_headers={'User-Agent':'TikTokReviewControl/1.0','Authorization':'Bearer '+os.environ['CONTROL_TOKEN']},
                               max_size=2**22,ping_interval=20,user_agent_header='TikTokReviewControl/1.0') as ws:
                reader,writer=await asyncio.open_connection('127.0.0.1',5900)
                async def upload():
                    while not stop.is_set():
                        data=await reader.read(65536)
                        if not data:break
                        await ws.send(data)
                async def download():
                    async for data in ws:
                        if not isinstance(data,bytes):raise RuntimeError('Unexpected relay frame')
                        writer.write(data);await writer.drain()
                tasks=[asyncio.create_task(upload()),asyncio.create_task(download())]
                try:
                    await asyncio.wait(tasks,return_when=asyncio.FIRST_COMPLETED)
                finally:
                    for task in tasks:task.cancel()
                    await asyncio.gather(*tasks,return_exceptions=True)
                    writer.close();await writer.wait_closed()
        except Exception:
            if not stop.is_set():await asyncio.sleep(0.5)


def wait_until(check,timeout=10):
    # Poll instead of fixed sleeps so the viewer can attach as soon as the display is up.
    deadline=time.monotonic()+timeout
    while time.monotonic()<deadline:
        if check():return True
        time.sleep(0.1)
    return False


def vnc_listening():
    try:
        with socket.create_connection(('127.0.0.1',5900),timeout=0.2):return True
    except OSError:return False


@contextmanager
def private_desktop():
    os.environ['DISPLAY'] = ':99'
    processes, stop = [], threading.Event()
    try:
        processes.append(subprocess.Popen(['Xvfb', ':99', '-screen', '0', '1440x900x24', '-nolisten', 'tcp'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
        if not wait_until(lambda: Path('/tmp/.X11-unix/X99').exists()):
            raise RuntimeError('Private display did not start')
        processes.append(subprocess.Popen(['x11vnc', '-display', ':99', '-localhost', '-nopw', '-forever', '-shared', '-rfbport', '5900'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
        if not wait_until(vnc_listening):
            raise RuntimeError('Private browser relay did not start')
        threading.Thread(target=lambda: asyncio.run(relay(stop)), daemon=True).start()
        yield
    finally:
        stop.set()
        for process in reversed(processes):
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)
