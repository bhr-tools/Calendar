// Command server runs Calendar: the JSON API, the CalDAV server and the
// embedded web app.
package main

import (
	"context"
	"flag"
	"log"
	"net/http"
	"time"
	_ "time/tzdata" // time zones without relying on the system database

	"github.com/bhr-tools/calendar/internal/api"
	"github.com/bhr-tools/calendar/internal/caldav"
	"github.com/bhr-tools/calendar/internal/db"
	"github.com/bhr-tools/calendar/internal/events"
	"github.com/bhr-tools/calendar/internal/feeds"
	"github.com/bhr-tools/calendar/web"
	"github.com/bhr-tools/kit/auth"
	"github.com/bhr-tools/kit/server"
)

// Each flag defaults to its environment variable (kit/server), so the binary
// is configured with flags (NixOS module) or environment alike.
func main() {
	cfg := server.Flags(8080, "calendar.db")
	timezone := flag.String("timezone", server.EnvOr("TIMEZONE", "Europe/Paris"), "time zone of events without one (env TIMEZONE)")
	refresh := flag.Duration("refresh", server.EnvDuration("REFRESH", 30*time.Minute), "interval between subscription downloads (env REFRESH)")
	flag.Parse()
	addr := cfg.Addr()

	loc, err := time.LoadLocation(*timezone)
	if err != nil {
		log.Fatalf("invalid time zone %q: %v", *timezone, err)
	}
	if *refresh < time.Minute {
		log.Fatalf("invalid refresh interval %s: at least 1m", *refresh)
	}

	store, err := db.Open(cfg.DBPath())
	if err != nil {
		log.Fatalf("database: %v", err)
	}
	defer store.Close()
	if err := ensureCalendar(store); err != nil {
		log.Fatalf("database: %v", err)
	}
	locks, err := auth.New(store.DB(), api.SessionCookie, cfg.NoAuth)
	if err != nil {
		log.Fatal(err)
	}

	svc := &events.Service{Store: store, Loc: loc}
	refresher := &feeds.Refresher{Store: store, Loc: loc, Interval: *refresh}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go refresher.Run(ctx)

	server.Timeout = 90 * time.Second // imports and exports of whole calendars
	log.Printf("database %s, time zone %s", cfg.DBPath(), loc)
	server.Run("Calendar", addr, newHandler(store, svc, refresher, locks, cfg.NoAuth))
}

// ensureCalendar creates a first calendar on a new database, so events can be
// added right away.
func ensureCalendar(store *db.Store) error {
	list, err := store.ListCalendars()
	if err != nil || len(list) > 0 {
		return err
	}
	_, err = store.CreateCalendar(db.CalendarInput{Name: "Personal", Color: "pine"})
	return err
}

// davMethods are the WebDAV methods clients may send to the site root before
// discovering /dav/.
var davMethods = map[string]bool{"PROPFIND": true, "REPORT": true, "PROPPATCH": true, "MKCALENDAR": true, http.MethodOptions: true}

// newHandler routes the API, the subscription feeds, CalDAV, the health
// check, the kit files and the web app (kit/server).
func newHandler(store *db.Store, svc *events.Service, refresher *feeds.Refresher, locks *auth.Auth, noAuth bool) http.Handler {
	dav := &caldav.Handler{Store: store, Events: svc}
	if !noAuth {
		dav.Passwords = locks
	}
	a := api.New(store, svc, refresher, locks)
	app := server.NoCache(http.FileServerFS(web.Files))
	return server.Handler(server.Options{
		API:  a.Handler(),
		Ping: store.Ping,
		Extra: func(mux *http.ServeMux) {
			mux.HandleFunc("GET "+api.FeedPrefix, a.Feed)
			mux.Handle(caldav.Prefix+"/", dav)
			mux.Handle(caldav.Prefix, http.RedirectHandler(caldav.Prefix+"/", http.StatusMovedPermanently))
			// RFC 6764 discovery.
			mux.Handle("/.well-known/caldav", http.RedirectHandler(caldav.Prefix+"/", http.StatusMovedPermanently))
			// The site root answers WebDAV clients probing it, the web app otherwise.
			mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/" && davMethods[r.Method] {
					dav.ServeHTTP(w, r)
					return
				}
				app.ServeHTTP(w, r)
			})
		},
	})
}
