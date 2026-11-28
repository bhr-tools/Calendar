// Package events edits calendars at the level of events and occurrences, on
// top of the stored iCalendar objects. Both the JSON API and CalDAV write
// through it, so every object is validated and indexed the same way.
package events

import (
	"errors"
	"sort"
	"strings"
	"time"

	"github.com/emersion/go-ical"
	"github.com/google/uuid"

	"github.com/bhr-tools/calendar/internal/cal"
	"github.com/bhr-tools/calendar/internal/db"
)

// Service is safe for concurrent use.
type Service struct {
	Store *db.Store
	// Loc interprets floating times (events without a time zone).
	Loc *time.Location
}

// InvalidError reports iCalendar data or event fields that cannot be stored.
type InvalidError struct{ Msg string }

func (e *InvalidError) Error() string { return e.Msg }

func invalid(err error) error {
	return &InvalidError{Msg: err.Error()}
}

// Put stores iCalendar data under calendarID/name, validating it first.
func (s *Service) Put(calendarID, name, data string, cond db.Condition) (*db.Object, bool, error) {
	c, err := cal.Parse(data)
	if err != nil {
		return nil, false, invalid(err)
	}
	return s.put(calendarID, name, data, c, cond)
}

func (s *Service) put(calendarID, name, data string, c *ical.Calendar, cond db.Condition) (*db.Object, bool, error) {
	info, err := cal.Inspect(c, s.Loc)
	if err != nil {
		return nil, false, invalid(err)
	}
	return s.Store.PutObject(db.Object{
		CalendarID: calendarID,
		Name:       name,
		UID:        info.UID,
		Data:       data,
		Search:     info.Search,
		FirstStart: info.First,
		LastEnd:    info.LastEnd,
	}, cond)
}

func (s *Service) save(o *db.Object, c *ical.Calendar) (*db.Object, error) {
	data, err := cal.Encode(c)
	if err != nil {
		return nil, invalid(err)
	}
	saved, _, err := s.put(o.CalendarID, o.Name, data, c, db.Condition{IfMatch: o.ETag})
	return saved, err
}

// Occurrence is an occurrence with the object it comes from.
type Occurrence struct {
	cal.Occurrence
	CalendarID string
	Name       string
	ReadOnly   bool
}

// Between returns the occurrences of the given calendars overlapping
// [from, to), sorted by start. Objects that cannot be read are skipped.
func (s *Service) Between(calendars []db.Calendar, from, to time.Time) ([]Occurrence, error) {
	list := []Occurrence{}
	for _, c := range calendars {
		objs, err := s.Store.ObjectsInRange(c.ID, from.Unix(), to.Unix())
		if err != nil {
			return nil, err
		}
		for _, o := range objs {
			parsed, err := cal.Parse(o.Data)
			if err != nil {
				continue
			}
			occs, err := cal.Expand(parsed, s.Loc, from, to)
			if err != nil {
				continue
			}
			for _, occ := range occs {
				list = append(list, Occurrence{Occurrence: occ, CalendarID: c.ID, Name: o.Name, ReadOnly: c.ReadOnly()})
			}
		}
	}
	sort.SliceStable(list, func(i, j int) bool { return list[i].Start.Before(list[j].Start) })
	return list, nil
}

// Create adds an event to a calendar.
func (s *Service) Create(calendarID string, f cal.Fields, loc *time.Location) (*db.Object, error) {
	uid := uuid.NewString()
	c, err := cal.New(uid, f, loc)
	if err != nil {
		return nil, invalid(err)
	}
	data, err := cal.Encode(c)
	if err != nil {
		return nil, invalid(err)
	}
	o, _, err := s.put(calendarID, uid+".ics", data, c, db.Condition{IfNoneMatch: true})
	return o, err
}

func (s *Service) load(calendarID, name string) (*db.Object, *ical.Calendar, error) {
	o, err := s.Store.GetObject(calendarID, name)
	if err != nil {
		return nil, nil, err
	}
	c, err := cal.Parse(o.Data)
	if err != nil {
		return nil, nil, invalid(err)
	}
	return o, c, nil
}

// Scope tells which occurrences of a recurring event an edit applies to.
type Scope string

const (
	ScopeAll  Scope = "all"
	ScopeThis Scope = "this"
	// ScopeFollowing is an occurrence and the ones after it. An edit splits
	// the series there: the earlier occurrences keep the object, the edited
	// ones become a new event.
	ScopeFollowing Scope = "following"
)

// Update edits an event. For a recurring event, recurrenceID names the
// edited occurrence and scope says whether only it or the whole series
// changes. A different targetCalendar moves the whole event there.
func (s *Service) Update(calendarID, name string, recurrenceID time.Time, scope Scope, f cal.Fields, targetCalendar string, loc *time.Location) (*db.Object, error) {
	o, c, err := s.load(calendarID, name)
	if err != nil {
		return nil, err
	}
	if scope == ScopeFollowing && !recurrenceID.IsZero() {
		split, err := s.updateFollowing(o, c, recurrenceID, f, targetCalendar, loc)
		if split != nil || err != nil {
			return split, err
		}
		// From the first occurrence: the whole series.
	}
	if scope == ScopeThis && !recurrenceID.IsZero() {
		if targetCalendar != "" && targetCalendar != calendarID {
			return nil, &InvalidError{Msg: "Only a whole series can move to another calendar"}
		}
		err = cal.UpdateOccurrence(c, recurrenceID, f, loc)
	} else {
		err = cal.UpdateSeries(c, recurrenceID, f, loc)
	}
	if err != nil {
		return nil, invalid(err)
	}
	saved, err := s.save(o, c)
	if err != nil {
		return nil, err
	}
	if targetCalendar != "" && targetCalendar != calendarID {
		return s.Store.MoveObject(calendarID, name, targetCalendar, "", db.Condition{IfMatch: saved.ETag})
	}
	return saved, nil
}

// updateFollowing splits a series at an occurrence and applies f to the
// part from there on, a new object in targetCalendar (or the same one). It
// returns nil, nil when the occurrence is the first one. The new series is
// written first, so a failure never loses occurrences.
func (s *Service) updateFollowing(o *db.Object, c *ical.Calendar, recurrenceID time.Time, f cal.Fields, targetCalendar string, loc *time.Location) (*db.Object, error) {
	uid := uuid.NewString()
	tail, err := cal.SplitFollowing(c, recurrenceID, uid, loc)
	if err != nil || tail == nil {
		return nil, invalidOrNil(err)
	}
	if err := cal.UpdateSeries(tail, recurrenceID, f, loc); err != nil {
		return nil, invalid(err)
	}
	data, err := cal.Encode(tail)
	if err != nil {
		return nil, invalid(err)
	}
	if targetCalendar == "" {
		targetCalendar = o.CalendarID
	}
	created, _, err := s.put(targetCalendar, uid+".ics", data, tail, db.Condition{IfNoneMatch: true})
	if err != nil {
		return nil, err
	}
	if _, err := cal.DeleteFollowing(c, recurrenceID, loc); err != nil {
		_ = s.Store.DeleteObject(created.CalendarID, created.Name, db.Condition{})
		return nil, invalid(err)
	}
	if _, err := s.save(o, c); err != nil {
		_ = s.Store.DeleteObject(created.CalendarID, created.Name, db.Condition{})
		return nil, err
	}
	return created, nil
}

func invalidOrNil(err error) error {
	if err == nil {
		return nil
	}
	return invalid(err)
}

// Delete removes an event, one occurrence of a recurring event, or an
// occurrence and the ones after it.
func (s *Service) Delete(calendarID, name string, recurrenceID time.Time, scope Scope) error {
	if scope == ScopeAll || recurrenceID.IsZero() {
		return s.Store.DeleteObject(calendarID, name, db.Condition{})
	}
	o, c, err := s.load(calendarID, name)
	if err != nil {
		return err
	}
	left := true
	if scope == ScopeFollowing {
		if left, err = cal.DeleteFollowing(c, recurrenceID, s.Loc); err != nil {
			return invalid(err)
		}
	} else {
		left = cal.DeleteOccurrence(c, recurrenceID, s.Loc)
	}
	if !left {
		return s.Store.DeleteObject(calendarID, name, db.Condition{IfMatch: o.ETag})
	}
	_, err = s.save(o, c)
	return err
}

// Search returns the next occurrence of each matching event that has not
// ended at now, soonest first. Events that are over are left out: the
// advanced search (SearchAll) has them.
func (s *Service) Search(calendars []db.Calendar, query string, now time.Time, limit int) ([]Occurrence, error) {
	byID := map[string]db.Calendar{}
	for _, c := range calendars {
		byID[c.ID] = c
	}
	objs, err := s.Store.SearchObjects(query, 200)
	if err != nil {
		return nil, err
	}
	words := strings.Fields(strings.ToLower(query))
	var list []Occurrence
	for _, o := range objs {
		c, ok := byID[o.CalendarID]
		if !ok {
			continue
		}
		parsed, err := cal.Parse(o.Data)
		if err != nil {
			continue
		}
		occ, ok := next(parsed, s.Loc, now, words)
		if ok {
			list = append(list, Occurrence{Occurrence: occ, CalendarID: c.ID, Name: o.Name, ReadOnly: c.ReadOnly()})
		}
	}
	sort.SliceStable(list, func(i, j int) bool { return list[i].Start.Before(list[j].Start) })
	if len(list) > limit {
		list = list[:limit]
	}
	return list, nil
}

// SearchAll returns every occurrence matching query, past and upcoming, in
// date order. Recurring events are expanded up to a year ahead; past the
// limit, the occurrences closest to now are kept.
func (s *Service) SearchAll(calendars []db.Calendar, query string, limit int) ([]Occurrence, error) {
	byID := map[string]db.Calendar{}
	for _, c := range calendars {
		byID[c.ID] = c
	}
	objs, err := s.Store.SearchObjects(query, 500)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	words := strings.Fields(strings.ToLower(query))
	list := []Occurrence{}
	for _, o := range objs {
		c, ok := byID[o.CalendarID]
		if !ok {
			continue
		}
		parsed, err := cal.Parse(o.Data)
		if err != nil {
			continue
		}
		occs, err := cal.Expand(parsed, s.Loc, time.Unix(0, 0), now.AddDate(1, 0, 0))
		if err != nil {
			continue
		}
		for _, occ := range occs {
			if matches(occ, words) {
				list = append(list, Occurrence{Occurrence: occ, CalendarID: c.ID, Name: o.Name, ReadOnly: c.ReadOnly()})
			}
		}
	}
	if len(list) > limit {
		sort.SliceStable(list, func(i, j int) bool {
			return distance(list[i].Start, now) < distance(list[j].Start, now)
		})
		list = list[:limit]
	}
	sort.SliceStable(list, func(i, j int) bool { return list[i].Start.Before(list[j].Start) })
	return list, nil
}

func distance(t, now time.Time) time.Duration {
	d := t.Sub(now)
	if d < 0 {
		// Past events rank after upcoming ones at the same distance.
		return -d + time.Hour
	}
	return d
}

func matches(o cal.Occurrence, words []string) bool {
	text := strings.ToLower(o.Title + " " + o.Location + " " + o.Notes)
	for _, w := range words {
		if !strings.Contains(text, w) {
			return false
		}
	}
	return true
}

// next finds the first matching occurrence that has not ended yet, looking
// a year ahead. Past events are left to the advanced search.
func next(c *ical.Calendar, loc *time.Location, now time.Time, words []string) (cal.Occurrence, bool) {
	occs, err := cal.Expand(c, loc, now, now.AddDate(1, 0, 0))
	if err != nil {
		return cal.Occurrence{}, false
	}
	for _, occ := range occs {
		if matches(occ, words) {
			return occ, true
		}
	}
	return cal.Occurrence{}, false
}

// IsInvalid reports whether err is an InvalidError.
func IsInvalid(err error) bool {
	var e *InvalidError
	return errors.As(err, &e)
}

// Export writes a calendar as one iCalendar file, readable by any calendar
// app.
func Export(store *db.Store, c *db.Calendar) (string, error) {
	objs, err := store.ListObjects(c.ID)
	if err != nil {
		return "", err
	}
	out := ical.NewCalendar()
	out.Props.SetText(ical.PropProductID, cal.ProdID)
	out.Props.SetText(ical.PropVersion, "2.0")
	out.Props.SetText("X-WR-CALNAME", c.Name)
	zones := map[string]bool{}
	var timezones, events []*ical.Component
	for _, o := range objs {
		parsed, err := cal.Parse(o.Data)
		if err != nil {
			continue
		}
		for _, child := range parsed.Children {
			switch child.Name {
			case ical.CompTimezone:
				id := ""
				if p := child.Props.Get(ical.PropTimezoneID); p != nil {
					id = p.Value
				}
				if !zones[id] {
					zones[id] = true
					timezones = append(timezones, child)
				}
			case ical.CompEvent:
				events = append(events, child)
			}
		}
	}
	if len(events) == 0 {
		// The encoder refuses a calendar without components: write it by hand.
		name := strings.NewReplacer(`\`, `\\`, ";", `\;`, ",", `\,`).Replace(c.Name)
		return "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:" + cal.ProdID + "\r\nX-WR-CALNAME:" + name + "\r\nEND:VCALENDAR\r\n", nil
	}
	out.Children = append(timezones, events...)
	return cal.Encode(out)
}
