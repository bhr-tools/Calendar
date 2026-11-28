package api

import (
	"fmt"
	"github.com/bhr-tools/kit/auth"

	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/bhr-tools/calendar/internal/db"
	"github.com/bhr-tools/calendar/internal/events"
	"github.com/bhr-tools/calendar/internal/feeds"
)

func setup(t *testing.T) (*httptest.Server, string) {
	t.Helper()
	store, err := db.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.Close() })
	c, err := store.CreateCalendar(db.CalendarInput{Name: "Personal"})
	if err != nil {
		t.Fatal(err)
	}
	paris, _ := time.LoadLocation("Europe/Paris")
	svc := &events.Service{Store: store, Loc: paris}
	srv := httptest.NewServer(New(store, svc, &feeds.Refresher{Store: store, Loc: paris}, noAuth(t, store)).Handler())
	t.Cleanup(srv.Close)
	return srv, c.ID
}

func call(t *testing.T, srv *httptest.Server, method, path string, body any, out any) int {
	t.Helper()
	var r io.Reader
	if body != nil {
		data, _ := json.Marshal(body)
		r = bytes.NewReader(data)
	}
	req, _ := http.NewRequest(method, srv.URL+path, r)
	req.Header.Set("Content-Type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if out != nil {
		_ = json.NewDecoder(res.Body).Decode(out)
	}
	return res.StatusCode
}

func list(t *testing.T, srv *httptest.Server) []eventJSON {
	t.Helper()
	var got []eventJSON
	if status := call(t, srv, "GET", "/api/events?from=2026-10-26&to=2026-11-02&tz=Europe/Paris", nil, &got); status != 200 {
		t.Fatalf("list: %d", status)
	}
	return got
}

func TestRecurringEditAndDelete(t *testing.T) {
	srv, calID := setup(t)
	rule := "FREQ=DAILY;COUNT=5"
	var created eventJSON
	status := call(t, srv, "POST", "/api/events", map[string]any{
		"calendar_id": calID, "title": "Deep work", "start": "2026-10-26T09:00:00+01:00", "end": "2026-10-26T11:00:00+01:00",
		"rrule": rule, "tz": "Europe/Paris",
	}, &created)
	if status != 201 || created.RRule != rule {
		t.Fatalf("create: %d %+v", status, created)
	}
	all := list(t, srv)
	if len(all) != 5 {
		t.Fatalf("got %d occurrences", len(all))
	}

	// Move Wednesday's occurrence only.
	wed := all[2]
	var moved eventJSON
	status = call(t, srv, "PATCH", "/api/events/"+calID+"/"+wed.Name, map[string]any{
		"title": "Deep work", "start": "2026-10-28T14:00:00+01:00", "end": "2026-10-28T16:00:00+01:00",
		"scope": "this", "recurrence_id": wed.RecurrenceID, "tz": "Europe/Paris",
	}, &moved)
	if status != 200 || moved.Start != "2026-10-28T14:00:00+01:00" {
		t.Fatalf("move this: %d %+v", status, moved)
	}
	// Rename the whole series from Friday's occurrence.
	fri := list(t, srv)[4]
	status = call(t, srv, "PATCH", "/api/events/"+calID+"/"+fri.Name, map[string]any{
		"title": "Focus", "start": fri.Start, "end": fri.End, "scope": "all", "recurrence_id": fri.RecurrenceID, "tz": "Europe/Paris",
	}, nil)
	if status != 200 {
		t.Fatalf("rename all: %d", status)
	}
	// Delete Tuesday's occurrence.
	tue := list(t, srv)[1]
	req, _ := http.NewRequest("DELETE", srv.URL+"/api/events/"+calID+"/"+tue.Name+"?scope=this&recurrence_id="+url.QueryEscape(tue.RecurrenceID), nil)
	if res, err := http.DefaultClient.Do(req); err != nil || res.StatusCode != 204 {
		t.Fatalf("delete this: %v %v", err, res.StatusCode)
	}

	got := list(t, srv)
	var summary []string
	for _, e := range got {
		summary = append(summary, e.Start[5:16]+" "+e.Title)
	}
	want := []string{"10-26T09:00 Focus", "10-28T14:00 Focus", "10-29T09:00 Focus", "10-30T09:00 Focus"}
	if len(summary) != len(want) {
		t.Fatalf("got %q, want %q", summary, want)
	}
	for i := range want {
		if summary[i] != want[i] {
			t.Fatalf("got %q, want %q", summary, want)
		}
	}
}

func TestReadOnlySubscription(t *testing.T) {
	srv, _ := setup(t)
	var cals []db.Calendar
	call(t, srv, "GET", "/api/calendars", nil, &cals)
	if len(cals) != 1 {
		t.Fatalf("calendars: %+v", cals)
	}
	var e map[string]string
	status := call(t, srv, "POST", "/api/events", map[string]any{"calendar_id": "missing", "title": "x", "start": "2026-10-26", "end": "2026-10-27", "all_day": true}, &e)
	if status != 404 {
		t.Fatalf("unknown calendar: %d %v", status, e)
	}
}

func TestPublishedFeed(t *testing.T) {
	store, err := db.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	c, _ := store.CreateCalendar(db.CalendarInput{Name: "Personal"})
	paris, _ := time.LoadLocation("Europe/Paris")
	svc := &events.Service{Store: store, Loc: paris}
	a := New(store, svc, &feeds.Refresher{Store: store, Loc: paris}, noAuth(t, store))
	mux := http.NewServeMux()
	mux.Handle("/api/", a.Handler())
	mux.HandleFunc("GET "+FeedPrefix, a.Feed)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	call(t, srv, "POST", "/api/events", map[string]any{
		"calendar_id": c.ID, "title": "Deep work", "start": "2026-10-26T09:00:00+01:00", "end": "2026-10-26T11:00:00+01:00",
	}, nil)
	get := func(path string) (int, string) {
		res, err := http.Get(srv.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		body, _ := io.ReadAll(res.Body)
		return res.StatusCode, string(body)
	}
	if status, _ := get(FeedPrefix + ".ics"); status != 404 {
		t.Fatalf("empty token: %d", status)
	}

	var published db.Calendar
	call(t, srv, "POST", "/api/calendars/"+c.ID+"/feed", nil, &published)
	if len(published.FeedToken) < 32 {
		t.Fatalf("token %q", published.FeedToken)
	}
	status, body := get(FeedPrefix + published.FeedToken + ".ics")
	if status != 200 || !strings.Contains(body, "SUMMARY:Deep work") {
		t.Fatalf("feed: %d %s", status, body)
	}

	// A new address replaces the old one; unpublishing removes it.
	var again db.Calendar
	call(t, srv, "POST", "/api/calendars/"+c.ID+"/feed", nil, &again)
	if status, _ := get(FeedPrefix + published.FeedToken + ".ics"); status != 404 {
		t.Fatalf("old address still served: %d", status)
	}
	call(t, srv, "DELETE", "/api/calendars/"+c.ID+"/feed", nil, nil)
	if status, _ := get(FeedPrefix + again.FeedToken + ".ics"); status != 404 {
		t.Fatalf("unpublished calendar still served: %d", status)
	}
}

func TestSearchAll(t *testing.T) {
	srv, calID := setup(t)
	for _, e := range []map[string]any{
		{"title": "Climbing", "start": "2020-03-04T18:00:00+01:00", "end": "2020-03-04T20:00:00+01:00", "rrule": "FREQ=WEEKLY;COUNT=3"},
		{"title": "Climbing gym", "start": time.Now().AddDate(0, 0, 3).Format(time.RFC3339), "end": time.Now().AddDate(0, 0, 3).Add(time.Hour).Format(time.RFC3339)},
		{"title": "Dentist", "start": time.Now().AddDate(0, 1, 0).Format(time.RFC3339), "end": time.Now().AddDate(0, 1, 0).Add(time.Hour).Format(time.RFC3339)},
	} {
		e["calendar_id"], e["tz"] = calID, "Europe/Paris"
		if status := call(t, srv, "POST", "/api/events", e, nil); status != 201 {
			t.Fatalf("create %v: %d", e["title"], status)
		}
	}
	var quick, all []eventJSON
	call(t, srv, "GET", "/api/search?q=climbing", nil, &quick)
	if len(quick) != 1 || quick[0].Title != "Climbing gym" {
		t.Fatalf("quick search: %v, want only the upcoming event", quick)
	}
	call(t, srv, "GET", "/api/search?q=climbing&all=1", nil, &all)
	if len(all) != 4 {
		t.Fatalf("full search: %d results, want every occurrence", len(all))
	}
	for i := 1; i < len(all); i++ {
		if all[i].Start < all[i-1].Start {
			t.Fatalf("not in date order: %s before %s", all[i-1].Start, all[i].Start)
		}
	}
	if !strings.HasPrefix(all[0].Start, "2020-03-04") || all[3].Title != "Climbing gym" {
		t.Fatalf("unexpected range: %s … %s", all[0].Start, all[3].Start)
	}
}

func TestEditSubscriptionAddress(t *testing.T) {
	srv, local := setup(t)
	var sub db.Calendar
	if status := call(t, srv, "POST", "/api/subscriptions", map[string]any{"name": "School", "url": "http://127.0.0.1:1/old.ics"}, &sub); status != 201 {
		t.Fatalf("subscribe: %d", status)
	}
	var got db.Calendar
	if status := call(t, srv, "PATCH", "/api/calendars/"+sub.ID, map[string]any{"url": " webcal://127.0.0.1:1/new.ics "}, &got); status != 200 {
		t.Fatalf("edit address: %d", status)
	}
	if got.SourceURL != "webcal://127.0.0.1:1/new.ics" || got.Name != "School" {
		t.Fatalf("after edit: %+v", got)
	}
	if got.RefreshError == "" {
		t.Fatalf("the new address was not downloaded: %+v", got)
	}
	if status := call(t, srv, "PATCH", "/api/calendars/"+sub.ID, map[string]any{"url": "not a feed"}, nil); status != 400 {
		t.Fatalf("bad address: %d", status)
	}
	if status := call(t, srv, "PATCH", "/api/calendars/"+local, map[string]any{"url": "https://example.com/x.ics"}, nil); status != 400 {
		t.Fatalf("address on a local calendar: %d", status)
	}
}

// noAuth is the kit's auth with -no-auth.
func noAuth(t *testing.T, store *db.Store) *auth.Auth {
	t.Helper()
	a, err := auth.New(store.DB(), SessionCookie, true)
	if err != nil {
		t.Fatal(err)
	}
	return a
}

func TestRecurringEditFollowing(t *testing.T) {
	srv, calID := setup(t)
	rule := "FREQ=DAILY;COUNT=5"
	var created eventJSON
	call(t, srv, "POST", "/api/events", map[string]any{
		"calendar_id": calID, "title": "Deep work", "start": "2026-10-26T09:00:00+01:00", "end": "2026-10-26T11:00:00+01:00",
		"rrule": rule, "tz": "Europe/Paris",
	}, &created)
	// Wednesday's occurrence only, then Thursday on: an hour later, renamed.
	wed := list(t, srv)[2]
	call(t, srv, "PATCH", "/api/events/"+calID+"/"+wed.Name, map[string]any{
		"title": "Deep work (lab)", "start": wed.Start, "end": wed.End, "scope": "this", "recurrence_id": wed.RecurrenceID, "tz": "Europe/Paris",
	}, nil)
	thu := list(t, srv)[3]
	var split eventJSON
	status := call(t, srv, "PATCH", "/api/events/"+calID+"/"+thu.Name, map[string]any{
		"title": "Focus", "start": "2026-10-29T10:00:00+01:00", "end": "2026-10-29T12:00:00+01:00",
		"scope": "following", "recurrence_id": thu.RecurrenceID, "tz": "Europe/Paris",
	}, &split)
	if status != 200 || split.Name == thu.Name || split.Start != "2026-10-29T10:00:00+01:00" || split.RRule != "FREQ=DAILY;COUNT=2" {
		t.Fatalf("following: %d %+v", status, split)
	}
	var summary []string
	for _, e := range list(t, srv) {
		summary = append(summary, e.Start[5:16]+" "+e.Title)
	}
	want := "[10-26T09:00 Deep work 10-27T09:00 Deep work 10-28T09:00 Deep work (lab) 10-29T10:00 Focus 10-30T10:00 Focus]"
	if got := fmt.Sprint(summary); got != want {
		t.Fatalf("got %s, want %s", got, want)
	}

	// From the first occurrence it is the whole series: no split.
	first := list(t, srv)[0]
	var same eventJSON
	call(t, srv, "PATCH", "/api/events/"+calID+"/"+first.Name, map[string]any{
		"title": "Morning", "start": first.Start, "end": first.End, "scope": "following", "recurrence_id": first.RecurrenceID, "tz": "Europe/Paris",
	}, &same)
	if same.Name != first.Name || len(list(t, srv)) != 5 {
		t.Fatalf("from the first: %+v", same)
	}
}
