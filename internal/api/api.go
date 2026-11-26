// Package api exposes calendars and events over a JSON HTTP API, for the web
// app. Authentication and the JSON helpers come from the kit.
package api

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/bhr-tools/calendar/internal/db"
	"github.com/bhr-tools/calendar/internal/events"
	"github.com/bhr-tools/calendar/internal/feeds"
	"github.com/bhr-tools/kit/auth"
	"github.com/bhr-tools/kit/httpx"
)

const (
	maxUploadBody = 20 << 20 // 20 MiB
	// SessionCookie keeps its first name: renaming it would sign everybody out.
	SessionCookie = "calendar_session"
)

// API holds the HTTP handlers.
type API struct {
	store  *db.Store
	events *events.Service
	feeds  *feeds.Refresher
	loc    *time.Location
	auth   *auth.Auth
}

// New returns the API, guarded by the master password (shared with CalDAV).
func New(store *db.Store, svc *events.Service, refresher *feeds.Refresher, locks *auth.Auth) *API {
	return &API{store: store, events: svc, feeds: refresher, loc: svc.Loc, auth: locks}
}

// Helpers of the kit, under the names the handlers use.
var (
	writeJSON  = httpx.WriteJSON
	writeError = httpx.WriteError
	decode     = httpx.Decode
)

// Handler returns the API routes, wrapped in their middlewares.
func (a *API) Handler() http.Handler {
	mux := http.NewServeMux()
	open := func(pattern string, h http.HandlerFunc) { mux.HandleFunc(pattern, h) }
	auth := func(pattern string, h http.HandlerFunc) { mux.Handle(pattern, a.auth.Require(h)) }

	a.auth.Routes(mux)

	auth("GET /api/info", a.info)

	auth("GET /api/calendars", a.listCalendars)
	auth("POST /api/calendars", a.createCalendar)
	auth("POST /api/subscriptions", a.subscribe)
	auth("PATCH /api/calendars/{id}", a.updateCalendar)
	auth("DELETE /api/calendars/{id}", a.deleteCalendar)
	auth("POST /api/calendars/{id}/refresh", a.refreshCalendar)
	auth("GET /api/calendars/{id}/export", a.exportCalendar)
	auth("POST /api/calendars/{id}/import", a.importCalendar)
	auth("POST /api/calendars/{id}/feed", a.publishCalendar)
	auth("DELETE /api/calendars/{id}/feed", a.unpublishCalendar)

	auth("GET /api/events", a.listEvents)
	auth("POST /api/events", a.createEvent)
	auth("PATCH /api/events/{calendar}/{name}", a.updateEvent)
	auth("DELETE /api/events/{calendar}/{name}", a.deleteEvent)
	auth("GET /api/search", a.search)

	open("/api/", func(w http.ResponseWriter, r *http.Request) {
		writeError(w, http.StatusNotFound, "Unknown API endpoint")
	})
	return httpx.RejectCrossSite(mux)
}

// info tells the web app how to connect other calendar apps.
func (a *API) info(w http.ResponseWriter, r *http.Request) {
	scheme := "http"
	if isHTTPS(r) {
		scheme = "https"
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"server":     scheme + "://" + r.Host + "/",
		"caldav_url": scheme + "://" + r.Host + "/dav/",
	})
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// fail answers with the status matching err: 404, 400 for invalid input, 409
// for a conflicting edit, 403 for read-only calendars, or 500 (logged, with a
// generic message).
func fail(w http.ResponseWriter, r *http.Request, err error) {
	var invalidEvent *events.InvalidError
	var conflict *db.UIDConflictError
	switch {
	case errors.Is(err, db.ErrReadOnly):
		writeError(w, http.StatusForbidden, "This calendar is a read-only subscription")
	case errors.Is(err, db.ErrPrecondition):
		writeError(w, http.StatusConflict, "The event changed in the meantime, reload and try again")
	case errors.As(err, &conflict):
		writeError(w, http.StatusConflict, "An event with the same UID already exists")
	case errors.As(err, &invalidEvent):
		writeError(w, http.StatusBadRequest, invalidEvent.Msg)
	default:
		httpx.Fail(w, r, err) // 404, 400 for invalid input, 500
	}
}

func isHTTPS(r *http.Request) bool {
	return r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")
}

// zone returns the time zone named by the request's "tz" (the browser's), or
// the server's.
func (a *API) zone(name string) *time.Location {
	if name != "" {
		if loc, err := time.LoadLocation(name); err == nil {
			return loc
		}
	}
	return a.loc
}
