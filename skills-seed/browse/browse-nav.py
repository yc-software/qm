import os
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    b = p.chromium.connect_over_cdp(os.environ["CDP_URL"])
    ctx = b.contexts[0]
    page = ctx.pages[0] if ctx.pages else ctx.new_page()
    page.goto(open("/tmp/wall-url.txt").read().strip(), timeout=60000)
    b.close()
