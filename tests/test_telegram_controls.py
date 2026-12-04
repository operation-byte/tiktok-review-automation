from types import SimpleNamespace
from scripts import remote_login

class Page:
    def __init__(self, *, url=remote_login.RATINGS_URL, labels=None, ratings=True, challenge=False, focused=True):
        self.url = url
        self.labels = ['WELIVE Supermarket SG'] if labels is None else labels
        self.ratings = ratings
        self.challenge = challenge
        self.focused = focused

    def evaluate(self, script):
        if script == '() => document.hasFocus()':
            return self.focused
        return dict(url=self.url, labels=self.labels, ratings=self.ratings, challenge=self.challenge)

    def goto(self, url, **kwargs):
        self.url = url


def test_login_requires_authenticated_ratings_and_correct_shop():
    observe = lambda page: remote_login.observe(page, 'welive_main')
    assert observe(Page()) == 'verified'
    assert observe(Page(url='https://seller-sg.tiktok.com/account/login')) == 'waiting'
    assert observe(Page(url='https://seller-sg.tiktok.com.evil.example/product/rating')) == 'waiting'
    assert observe(Page(challenge=True)) == 'waiting'
    assert observe(Page(labels=[])) == 'waiting'
    assert observe(Page(labels=['Snacker’s Box SG'])) == 'wrong_shop'
    assert observe(Page(labels=['Konomi Living', 'WELIVE Supermarket SG'])) == 'wrong_shop'
    assert observe(Page(ratings=False)) == 'checking'


def fake_clock(monkeypatch):
    clock = [0.]
    monkeypatch.setattr(remote_login.time, 'monotonic', lambda: clock[0])
    monkeypatch.setattr(remote_login.time, 'sleep', lambda n: clock.__setitem__(0, clock[0] + n))
    return clock


def test_checks_and_saves_without_any_viewer_save_action(monkeypatch):
    fake_clock(monkeypatch)
    seen = []
    assert remote_login.wait_for_verified_login(
        SimpleNamespace(pages=[Page()]), 'welive_main', timeout=3,
        viewer_opened=lambda: True, status=seen.append)
    assert seen == ['checking']


def test_does_not_save_before_open_or_from_old_background_shop_tab(monkeypatch):
    fake_clock(monkeypatch)
    seen = []
    live = Page(labels=['Konomi Living'])
    old = Page(focused=False)
    context = SimpleNamespace(pages=[live, old])
    assert not remote_login.wait_for_verified_login(context, 'welive_main', timeout=3,
                                                     viewer_opened=lambda: False, status=seen.append)
    assert seen == []
    assert not remote_login.wait_for_verified_login(context, 'welive_main', timeout=3,
                                                     viewer_opened=lambda: True, status=seen.append)
    assert seen and set(seen) == {'wrong_shop'}


def test_signed_in_home_automatically_loads_protected_ratings(monkeypatch):
    fake_clock(monkeypatch)
    home = Page(url='https://seller-sg.tiktok.com/homepage', ratings=False)
    pages = [home]
    def new_page():
        home.focused = False
        pages.append(Page())
        return pages[-1]
    seen = []
    assert remote_login.wait_for_verified_login(SimpleNamespace(pages=pages, new_page=new_page),
        'welive_main', timeout=5, viewer_opened=lambda: True, status=seen.append)
    assert len(pages) == 2
    assert pages[-1].url == remote_login.RATINGS_URL

def test_manual_check_does_not_persist_an_unverified_session(monkeypatch):
    fake_clock(monkeypatch)
    seen = []
    assert not remote_login.wait_for_verified_login(
        SimpleNamespace(pages=[Page(labels=[])]), 'welive_main', timeout=2,
        viewer_opened=lambda: True, status=seen.append, requested=lambda: True)
    assert seen and set(seen) == {'not_verified'}
