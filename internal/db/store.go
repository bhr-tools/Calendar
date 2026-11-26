// Package db persists calendars, their iCalendar objects, the change log used
// by CalDAV sync, and authentication data in a single SQLite file.
package db

import (
	"database/sql"
	"errors"
	"time"

	"github.com/bhr-tools/kit/httpx"
	kitstore "github.com/bhr-tools/kit/store"
)

// ErrNotFound is returned when the requested row does not exist (the kit's,
// so httpx.Fail answers 404).
var ErrNotFound = httpx.ErrNotFound

// ErrPrecondition is returned when an If-Match / If-None-Match condition fails.
var ErrPrecondition = errors.New("precondition failed")

// ErrReadOnly is returned when writing to a subscribed calendar.
var ErrReadOnly = errors.New("calendar is read-only")

// ValidationError reports rejected input. Its message is meant for the user.
type ValidationError = httpx.ValidationError

func invalid(format string, args ...any) error {
	return httpx.Invalid(format, args...)
}

// Store is safe for concurrent use.
type Store struct {
	db *sql.DB
}

// querier is implemented by both *sql.DB and *sql.Tx.
type querier interface {
	Exec(query string, args ...any) (sql.Result, error)
	Query(query string, args ...any) (*sql.Rows, error)
	QueryRow(query string, args ...any) *sql.Row
}

// Open opens (creating it if needed) the database at path and migrates it.
func Open(path string) (*Store, error) {
	sqlDB, err := kitstore.Open(path, migrations)
	if err != nil {
		return nil, err
	}
	return &Store{db: sqlDB}, nil
}

// DB is the database, shared with the kit's auth.
func (s *Store) DB() *sql.DB { return s.db }

// Close closes the database.
func (s *Store) Close() error {
	return s.db.Close()
}

// Ping checks that the database answers.
func (s *Store) Ping() error {
	return s.db.Ping()
}

// tx runs fn inside a transaction, committed only if fn returns nil.
func (s *Store) tx(fn func(tx *sql.Tx) error) error { return kitstore.Tx(s.db, fn) }

// migrations are applied in order by the kit (PRAGMA user_version records
// how many ran). The auth tables of the first one are the kit's.
// Never edit a released migration: append a new one instead.
var migrations = []string{
	// 1: base schema.
	`CREATE TABLE calendars (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		color TEXT NOT NULL,
		position INTEGER NOT NULL DEFAULT 0,
		hidden INTEGER NOT NULL DEFAULT 0,
		-- Subscriptions are read-only copies of an iCalendar feed.
		source_url TEXT,
		refreshed_at TEXT,
		refresh_error TEXT,
		-- Incremented on every change of the calendar's objects (CalDAV ctag
		-- and sync token).
		sync_token INTEGER NOT NULL DEFAULT 0,
		created_at DATETIME DEFAULT CURRENT_TIMESTAMP
	);

	-- One iCalendar object per row: an event and its overridden occurrences,
	-- stored exactly as the client sent it.
	CREATE TABLE objects (
		calendar_id TEXT NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
		name TEXT NOT NULL,
		uid TEXT NOT NULL,
		etag TEXT NOT NULL,
		data TEXT NOT NULL,
		search TEXT NOT NULL DEFAULT '',
		-- Unix seconds bounding every occurrence (last_end is MaxEnd for
		-- endless recurrences).
		first_start INTEGER NOT NULL,
		last_end INTEGER NOT NULL,
		modified_at TEXT NOT NULL,
		PRIMARY KEY (calendar_id, name)
	);
	CREATE UNIQUE INDEX idx_objects_uid ON objects(calendar_id, uid);
	CREATE INDEX idx_objects_range ON objects(calendar_id, first_start, last_end);

	-- Latest change of each object, for CalDAV sync-collection.
	CREATE TABLE changes (
		calendar_id TEXT NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
		name TEXT NOT NULL,
		token INTEGER NOT NULL,
		deleted INTEGER NOT NULL,
		PRIMARY KEY (calendar_id, name)
	);
	CREATE INDEX idx_changes_token ON changes(calendar_id, token);

	CREATE TABLE auth_settings (
		key TEXT PRIMARY KEY,
		value TEXT NOT NULL
	);
	CREATE TABLE auth_sessions (
		token TEXT PRIMARY KEY,
		created_at DATETIME DEFAULT CURRENT_TIMESTAMP
	);`,
	// 2: secret addresses of read-only iCalendar feeds (for apps that can
	// subscribe to a URL but not log in, such as Google Calendar).
	`ALTER TABLE calendars ADD COLUMN feed_token TEXT;
	CREATE UNIQUE INDEX idx_calendars_feed ON calendars(feed_token);`,
	// 3: apps connected to one calendar, by token (dropped by 4).
	`CREATE TABLE app_tokens (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		name TEXT NOT NULL,
		calendar_id TEXT NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
		token_hash TEXT NOT NULL UNIQUE,
		created_at TEXT NOT NULL,
		used_at TEXT
	);`,
	// 4: connecting another app to a calendar is gone: phone and desktop
	// apps use CalDAV, read-only ones the secret address.
	`DROP TABLE app_tokens;`,
}

func newID() string {
	return kitstore.NewID()
}

func now() string {
	return time.Now().UTC().Format(time.RFC3339)
}

func exists(q querier, query string, args ...any) (bool, error) {
	return kitstore.Exists(q, query, args...)
}

func nullString(ns sql.NullString) string {
	if !ns.Valid {
		return ""
	}
	return ns.String
}

func nullable(s string) any {
	if s == "" {
		return nil
	}
	return s
}
