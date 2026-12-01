"""End-to-end smoke test of the web app in Chromium (desktop and phone).

Run against a fresh instance (see tests/e2e/run.sh). Screenshots are written
to $OUT. The browser clock is frozen on Monday 26 October 2026, 09:30 (Paris).
"""
import os
import re
import sys
from datetime import datetime
from zoneinfo import ZoneInfo

from playwright.sync_api import sync_playwright, expect

BASE = os.environ.get("BASE_URL", "http://localhost:18080")
OUT = os.environ.get("OUT", "/tmp")
FEED = os.environ.get("FEED_URL", "")
PASSWORD = "correct horse"
NOW = datetime(2026, 10, 26, 9, 30, tzinfo=ZoneInfo("Europe/Paris"))
errors = []


def watch(page):
    page.on("console", lambda m: m.type in ("error", "warning") and "401" not in m.text
            and errors.append(f"console {m.type}: {m.text}"))
    page.on("pageerror", lambda e: errors.append(f"page error: {e}"))


def shot(page, name):
    page.wait_for_timeout(250)
    page.screenshot(path=f"{OUT}/{name}.png")


def rect(locator):
    return locator.evaluate("e => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; }")


def column(page, day_index):
    return page.locator(".day-col").nth(day_index)


def slot_point(page, day_index, minutes):
    """Viewport coordinates of a time in a day column of the week grid."""
    col = column(page, day_index).bounding_box()
    hour = page.evaluate("parseFloat(getComputedStyle(document.querySelector('.grid')).getPropertyValue('--hour'))")
    return col["x"] + col["width"] / 2, col["y"] + minutes / 60 * hour


def drag(page, start, end, ctrl=False):
    page.mouse.move(*start)
    page.mouse.down()
    if ctrl:
        page.keyboard.down("Control")
    steps = 8
    for i in range(1, steps + 1):
        page.mouse.move(start[0] + (end[0] - start[0]) * i / steps, start[1] + (end[1] - start[1]) * i / steps)
    page.mouse.up()
    if ctrl:
        page.keyboard.up("Control")
    page.wait_for_timeout(400)


def event(page, title):
    return page.locator(".event:not(.ghost)", has_text=title)


def desktop(browser):
    ctx = browser.new_context(viewport={"width": 1400, "height": 900}, timezone_id="Europe/Paris", locale="en-GB",
                              color_scheme="dark")
    page = ctx.new_page()
    page.clock.install(time=NOW)
    watch(page)
    page.goto(BASE)

    # First run: choose the password.
    page.get_by_placeholder("At least 4 characters").fill(PASSWORD)
    page.get_by_placeholder("Repeat the password").fill(PASSWORD)
    page.get_by_role("button", name="Set password and continue").click()
    expect(page.locator(".grid")).to_be_visible()
    expect(page.locator("#view-title")).to_contain_text("Oct – Nov 2026")
    expect(page.locator(".day-head.today")).to_contain_text("26")
    expect(page.locator(".grid-head .week-number")).to_have_text("W44")
    shot(page, "01-week-empty")

    # Draw an event on Tuesday 10:00 – 11:30 and name it.
    page.locator(".grid-body").evaluate("el => el.scrollTop = 0")
    drag(page, slot_point(page, 1, 10 * 60 + 5), slot_point(page, 1, 11 * 60 + 30))
    expect(page.locator(".draft-form")).to_be_visible()
    expect(page.locator(".draft-when")).to_contain_text("10:00 – 11:30")
    # Drawing does not select the hour labels.
    assert page.evaluate("getSelection().toString()") == "", "drag selected text"
    page.keyboard.type("Deep work")
    page.keyboard.press("Enter")
    expect(event(page, "Deep work")).to_have_count(1)
    expect(event(page, "Deep work")).to_contain_text("10:00 – 11:30")
    shot(page, "02-created")

    # Click opens the editor; rename and save with Ctrl+Enter.
    event(page, "Deep work").click()
    expect(page.locator(".modal.editor")).to_be_visible()
    # The title is focused with the cursor at its end, not selected.
    assert page.evaluate("[document.activeElement.selectionStart, document.activeElement.selectionEnd]") == [9, 9]
    expect(page.locator(".editor-times")).to_have_class("editor-times one-day")
    expect(page.locator(".editor-duration")).to_have_text("1h30")
    # An end before the start means the next day: the end day appears.
    page.locator(".time-field input").nth(1).fill("8")
    page.keyboard.press("Enter")
    expect(page.locator(".editor-times")).to_have_class("editor-times days")
    expect(page.locator(".date-field.end input")).to_have_value("Wed 28 Oct")
    page.locator(".date-field.end input").fill("27 oct")
    page.keyboard.press("Enter")
    page.locator(".time-field input").nth(1).fill("11h30")
    page.keyboard.press("Tab")
    expect(page.locator(".editor-times")).to_have_class("editor-times one-day")
    page.locator(".editor-title").fill("Deep work: calendar")
    maps = page.locator(".editor-row a[title='Open in Google Maps']")
    expect(maps).to_be_hidden()
    page.locator(".editor-row .input[placeholder=Location]").fill("2 rue Camichel, Toulouse")
    expect(maps).to_have_attribute("href", "https://www.google.com/maps/search/?api=1&query=2%20rue%20Camichel%2C%20Toulouse")
    page.locator(".editor-row .input[placeholder=Location]").fill("Home")
    page.keyboard.press("Control+Enter")
    expect(page.locator(".modal.editor")).to_have_count(0)
    expect(event(page, "Deep work: calendar")).to_have_count(1)

    # Ctrl+drag to Wednesday copies it; a plain drag moves it.
    src = event(page, "Deep work: calendar").bounding_box()
    start = (src["x"] + src["width"] / 2, src["y"] + 10)
    target = slot_point(page, 2, 14 * 60)
    drag(page, start, (target[0], target[1] + 10), ctrl=True)
    expect(event(page, "Deep work: calendar")).to_have_count(2)
    copy = column(page, 2).locator(".event", has_text="Deep work")
    expect(copy).to_contain_text("14:00 – 15:30")
    shot(page, "03-copied")

    box = copy.bounding_box()
    to = slot_point(page, 3, 16 * 60)
    drag(page, (box["x"] + box["width"] / 2, box["y"] + 10), (to[0], to[1] + 10))
    moved = column(page, 3).locator(".event", has_text="Deep work")
    expect(moved).to_contain_text("16:00 – 17:30")
    expect(column(page, 2).locator(".event")).to_have_count(0)

    # Resize from the bottom edge to 18:00.
    box = moved.bounding_box()
    end = slot_point(page, 3, 18 * 60)
    drag(page, (box["x"] + box["width"] / 2, box["y"] + box["height"] - 2), end)
    expect(column(page, 3).locator(".event", has_text="Deep work")).to_contain_text("16:00 – 18:00")

    # The right edge of a column stays free: a drag there creates an event over a busy slot.
    col = column(page, 3).bounding_box()
    edge = col["x"] + col["width"] - 4
    drag(page, (edge, slot_point(page, 3, 16 * 60 + 30)[1] + 2), (edge, slot_point(page, 3, 17 * 60 + 30)[1] - 2))
    expect(page.locator(".draft-when")).to_contain_text("16:30 – 17:30")
    page.keyboard.press("Escape")
    expect(page.locator(".draft-form")).to_have_count(0)

    # Keyboard: select, move, copy / paste, delete and undo.
    page.locator("body").click(position={"x": 5, "y": 5})
    page.keyboard.press("Escape")
    page.keyboard.press("j")
    expect(page.locator(".event.selected")).to_have_count(1)
    page.keyboard.press("Shift+J")
    page.keyboard.press("Shift+J")
    expect(page.locator(".event.selected")).to_contain_text("10:30 – 12:00")
    page.keyboard.press("Shift+L")
    expect(column(page, 2).locator(".event.selected")).to_have_count(1)
    page.keyboard.press("y")
    page.keyboard.press("l")  # next week
    expect(page.locator("#view-title")).to_contain_text("November")
    page.keyboard.press("p")
    expect(page.locator(".event", has_text="Deep work")).to_have_count(1)
    page.keyboard.press("x")
    expect(page.locator(".event", has_text="Deep work")).to_have_count(0)
    page.get_by_role("button", name="Undo").click()
    expect(page.locator(".event", has_text="Deep work")).to_have_count(1)
    # u goes further back: the paste (the event brought back above, under
    # its new name), then the keyboard moves one by one.
    page.keyboard.press("u")
    expect(page.locator(".event", has_text="Deep work")).to_have_count(0)
    page.keyboard.press("h")
    page.wait_for_timeout(300)
    page.keyboard.press("u")
    expect(column(page, 1).locator(".event", has_text="Deep work")).to_contain_text("10:30 – 12:00")
    page.keyboard.press("u")
    expect(column(page, 1).locator(".event", has_text="Deep work")).to_contain_text("10:15 – 11:45")
    page.keyboard.press("?")
    expect(page.locator(".modal.help")).to_contain_text("Undo")
    page.keyboard.press("Escape")

    # Quick add.
    page.keyboard.press("q")
    page.keyboard.type("Sport demain 18h-19h30 @Gym")
    expect(page.locator(".token-chip.date")).to_contain_text("18:00 – 19:30")
    page.keyboard.press("Enter")
    expect(event(page, "Sport")).to_contain_text("18:00 – 19:30")

    # A recurring event from the editor (on today, Monday), then move one
    # occurrence only.
    page.keyboard.press("t")
    page.keyboard.press("a")
    page.locator(".editor-title").fill("Standup")
    times = page.locator(".time-field input")
    times.first.fill("9h")
    page.keyboard.press("Tab")
    # The end kept the length (one hour) and its list shows durations.
    expect(times.nth(1)).to_have_value("10:00")
    expect(page.locator(".time-list:not([hidden]) .time-option.active")).to_contain_text("10:00")
    expect(page.locator(".time-list:not([hidden]) .time-option.active")).to_contain_text("1h")
    shot(page, "04-editor")
    page.keyboard.press("ArrowUp")
    page.keyboard.press("ArrowUp")
    page.keyboard.press("ArrowUp")
    expect(times.nth(1)).to_have_value("09:15")
    page.keyboard.press("Enter")
    expect(page.locator(".editor-duration")).to_have_text("15 min")
    page.locator(".modal.editor select").first.select_option(label="Every weekday (Mon – Fri)")
    page.get_by_role("button", name="Create").click()
    expect(event(page, "Standup")).to_have_count(5)
    standup = column(page, 4).locator(".event", has_text="Standup")
    box = standup.bounding_box()
    to = slot_point(page, 4, 11 * 60)
    drag(page, (box["x"] + box["width"] / 2, box["y"] + 4), (to[0], to[1] + 4))
    page.get_by_role("button", name="This event").click()
    expect(column(page, 4).locator(".event", has_text="Standup")).to_contain_text("11:00")
    expect(column(page, 3).locator(".event", has_text="Standup")).to_contain_text("09:00")
    # Rename from Tuesday on: Monday keeps its name, the moved Friday follows.
    column(page, 1).locator(".event", has_text="Standup").click()
    page.locator(".editor-title").fill("Standup v2")
    page.locator(".modal.editor").get_by_role("button", name="Save").click()
    expect(page.locator(".modal.dialog")).to_contain_text("following")
    shot(page, "04a-edit-following")
    page.get_by_role("button", name="This and following").click()
    expect(event(page, "Standup v2")).to_have_count(4)
    expect(column(page, 0).locator(".event", has_text="Standup v2")).to_have_count(0)
    expect(column(page, 4).locator(".event", has_text="Standup v2")).to_contain_text("11:00")
    # Delete from Wednesday on: Monday and Tuesday stay, the moved Friday goes.
    column(page, 2).locator(".event", has_text="Standup").click()
    page.locator(".modal.editor").get_by_role("button", name="Delete").click()
    expect(page.locator(".modal.dialog")).to_contain_text("following")
    shot(page, "04b-delete-following")
    page.get_by_role("button", name="This and following").click()
    expect(event(page, "Standup")).to_have_count(2)
    expect(column(page, 1).locator(".event", has_text="Standup")).to_have_count(1)

    # All-day event from the strip.
    page.locator(".allday-cell").nth(5).click()
    page.keyboard.type("Hiking")
    page.keyboard.press("Enter")
    expect(page.locator(".bar", has_text="Hiking")).to_have_count(1)
    shot(page, "04-week-filled")

    # Subscription to an iCalendar feed (read-only).
    if FEED:
        page.locator("#add-calendar").click()
        page.get_by_role("menuitem", name="Subscribe to a feed (.ics)").click()
        page.get_by_placeholder("https://… or webcal://…").fill(FEED)
        page.get_by_placeholder("School timetable").fill("INP")
        page.get_by_role("button", name="Subscribe").click()
        expect(page.locator(".calendar-row", has_text="INP")).to_have_count(1)
        page.keyboard.press("g")
        page.keyboard.type("2026-12-08")
        page.keyboard.press("Enter")
        expect(page.locator(".event.readonly").first).to_be_visible()
        shot(page, "05-subscription")
        page.locator(".event.readonly").first.click()
        expect(page.locator(".editor-readonly").first).to_contain_text("read-only")
        page.keyboard.press("Escape")
        page.keyboard.press("t")

    # Go to a day: the kit's month calendar follows what is typed, a click jumps.
    page.keyboard.press("g")
    page.keyboard.type("15 nov")
    expect(page.locator(".modal.goto .cal-title")).to_have_text("November 2026")
    expect(page.locator(".modal.goto .cal-day.selected")).to_have_text("15")
    page.locator(".modal.goto .cal-day[aria-label='Tue 17 Nov']").click()
    expect(page.locator(".modal.goto")).to_have_count(0)
    expect(page.locator("#view-title")).to_contain_text("Nov")
    page.keyboard.press("t")

    # Month view, search, help, light theme.
    page.keyboard.press("m")
    expect(page.locator(".month-grid")).to_be_visible()
    expect(page.locator(".month-cell .week-number")).to_have_count(6)
    expect(page.locator(".chip-title", has_text=re.compile("^Sport$"))).to_have_count(1)
    shot(page, "06-month")
    page.keyboard.press("/")
    page.keyboard.type("sport gym")
    expect(page.locator(".picker-item .picker-label", has_text=re.compile("^Sport$"))).to_have_count(1)
    page.keyboard.press("Enter")
    expect(page.locator(".chip.selected .chip-title", has_text=re.compile("^Sport$"))).to_have_count(1)

    # Advanced search from the quick search: every occurrence, past ones greyed.
    page.keyboard.press("/")
    page.keyboard.type("standup")
    page.keyboard.press("Tab")
    expect(page.locator(".modal.search-page")).to_be_visible()
    expect(page.locator(".search-row.past")).to_have_count(1)  # this morning's, at 9:00
    expect(page.locator(".search-now")).to_be_visible()
    # Monday and Tuesday: the series was cut on Wednesday.
    expect(page.locator(".search-row")).to_have_count(2)
    shot(page, "06b-advanced-search")
    page.locator(".search-filters").get_by_role("button", name="Past").click()
    expect(page.locator(".search-row")).to_have_count(1)
    page.keyboard.press("Escape")
    expect(page.locator(".modal.search-page")).to_have_count(0)

    # From an event: the events with exactly the same title.
    page.keyboard.press("w")
    event(page, "Sport").click()
    page.get_by_role("button", name="Same title").click()
    expect(page.locator(".search-page .picker-input")).to_have_value("Sport")
    expect(page.locator(".search-row")).to_have_count(1)
    page.locator(".search-row").click()
    expect(page.locator(".modal.search-page")).to_have_count(0)
    expect(page.locator(".event.selected", has_text="Sport")).to_have_count(1)
    page.wait_for_timeout(400)  # the jump to the event reloads, then selects

    # The day view shows yesterday, today and tomorrow.
    page.keyboard.press("t")
    page.keyboard.press("d")
    expect(page.locator(".day-col")).to_have_count(3)
    expect(page.locator(".day-head .day-number")).to_have_text(["25", "26", "27"])
    expect(page.locator(".day-head.today")).to_contain_text("26")
    page.keyboard.press("m")
    page.keyboard.press("?")
    expect(page.locator(".modal.help")).to_be_visible()
    shot(page, "07-help")
    page.keyboard.press("Escape")
    page.emulate_media(color_scheme="light")
    page.keyboard.press("w")
    shot(page, "08-week-light")
    page.emulate_media(color_scheme="dark")

    page.locator("#connect-button").click()
    expect(page.locator(".copy-field input").nth(1)).to_have_value(re.compile(r"^http://.+/dav/$"))
    shot(page, "09-connect")
    page.keyboard.press("Escape")

    # Secret address for Google Calendar: readable without logging in.
    page.locator(".calendar-row", has_text="Personal").hover()
    page.locator(".calendar-row", has_text="Personal").get_by_title("Calendar options").click()
    page.get_by_text("Secret address").click()
    page.get_by_role("button", name="Create the address").click()
    address = page.locator(".copy-field input")
    expect(address).to_have_value(re.compile(r"/ics/[\w-]{32}\.ics$"))
    shot(page, "10-secret-address")
    feed = browser.new_context().request.get(address.input_value())
    assert feed.status == 200 and "SUMMARY:Deep work" in feed.text(), feed.text()[:300]
    page.keyboard.press("Escape")

    ctx.close()


def phone(browser):
    ctx = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True,
                              has_touch=True, timezone_id="Europe/Paris", locale="en-GB")
    page = ctx.new_page()
    page.clock.install(time=NOW)
    watch(page)
    page.goto(BASE)
    page.get_by_placeholder("Master password").fill(PASSWORD)
    page.get_by_role("button", name="Unlock").click()
    expect(page.locator(".grid")).to_be_visible()
    expect(page.locator(".day-col")).to_have_count(3)
    shot(page, "10-phone-day")
    column(page, 1).locator(".event", has_text="Standup").click()
    page.get_by_title("All events with this title").click()
    expect(page.locator(".search-row.past")).to_have_count(1)
    shot(page, "10b-phone-search")
    page.locator(".search-header").get_by_title("Close (Esc)").click()
    # Quick add fills the screen; Cancel and Add event at the bottom.
    page.locator("#fab").click()
    expect(page.locator(".quick-input")).to_be_visible()
    add = rect(page.get_by_role("button", name="Add event"))
    assert add["y"] > 700, f"Add event not at the bottom: {add}"
    shot(page, "11-phone-quick-add")
    page.get_by_role("button", name="Cancel").click()
    expect(page.locator(".quick-input")).to_have_count(0)

    # Tabs: Days, Week, Month, Calendars.
    page.locator(".tab[data-tab=week]").click()
    expect(page.locator(".day-col")).to_have_count(7)
    page.locator(".tab[data-tab=day]").click()
    expect(page.locator(".day-col")).to_have_count(3)
    # A swipe across the view moves by one period (real touches).
    title = page.locator("#view-title").inner_text()
    cdp = ctx.new_cdp_session(page)
    touch = lambda kind, x=None: cdp.send("Input.dispatchTouchEvent", {"type": kind, "touchPoints": [] if x is None else [{"x": x, "y": 500}]})
    touch("touchStart", 320)
    for x in range(300, 100, -20):
        touch("touchMove", x)
        page.wait_for_timeout(16)
    touch("touchEnd")
    expect(page.locator("#view-title")).not_to_have_text(title)
    page.locator("#today-button").click()
    expect(page.locator("#view-title")).to_have_text(title)
    page.locator(".tab[data-tab=calendars]").click()
    expect(page.locator(".calendar-row", has_text="Personal")).to_be_visible()
    expect(page.locator(".grid")).to_be_hidden()
    shot(page, "12-phone-sidebar")
    page.locator("#fab").click()
    expect(page.locator(".menu-item", has_text="New calendar")).to_be_visible()
    page.keyboard.press("Escape")
    ctx.close()


with sync_playwright() as p:
    browser = p.chromium.launch()
    try:
        desktop(browser)
        phone(browser)
    except Exception:
        # Keep a picture of the failing step.
        for ctx in browser.contexts:
            for page in ctx.pages:
                page.screenshot(path=f"{OUT}/failure.png")
        raise
    finally:
        browser.close()

if errors:
    print("\n".join(errors))
    sys.exit(1)
print("smoke test passed")
