// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func queueRecord(app string, start time.Time) Record {
	return Record{
		Device: "win-home", Source: "pc-agent", Kind: "foreground",
		Start: start, End: start.Add(time.Minute), App: app,
		SchemaVersion:  1,
		IdempotencyKey: "win-home:" + start.Format(time.RFC3339) + ":" + app,
	}
}

func TestQueueAppendPeekRemove(t *testing.T) {
	dir := t.TempDir()
	q, err := OpenQueue(dir, 50000, nil)
	if err != nil {
		t.Fatal(err)
	}
	for i, app := range []string{"a.exe", "b.exe", "c.exe"} {
		if err := q.Append(queueRecord(app, at(9, i, 0))); err != nil {
			t.Fatal(err)
		}
	}
	if q.Len() != 3 {
		t.Fatalf("Len = %d, want 3", q.Len())
	}
	recs, lines, err := q.Peek(2)
	if err != nil || len(recs) != 2 || lines != 2 || recs[0].App != "a.exe" || recs[1].App != "b.exe" {
		t.Fatalf("Peek(2) = %v, %d, %v", recs, lines, err)
	}
	if q.Len() != 3 {
		t.Fatalf("Peek removed records: Len = %d", q.Len())
	}
	if err := q.RemoveFirst(lines); err != nil {
		t.Fatal(err)
	}
	recs, lines, err = q.Peek(500)
	if err != nil || len(recs) != 1 || lines != 1 || recs[0].App != "c.exe" {
		t.Fatalf("after remove Peek = %v, %d, %v", recs, lines, err)
	}
	// Reopening sees the same pending record (crash/restart survival).
	q2, err := OpenQueue(dir, 50000, nil)
	if err != nil {
		t.Fatal(err)
	}
	if q2.Len() != 1 {
		t.Errorf("reopened Len = %d, want 1", q2.Len())
	}
}

func TestQueueCorruptLineSkippedAndCleared(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "queue.jsonl")
	// A torn write from a power cut, then a valid record.
	content := "{\"device\":\"win-home\",\"sta\n" +
		`{"device":"win-home","source":"pc-agent","kind":"foreground","start":"2026-12-18T09:00:00+09:00","end":"2026-12-18T09:01:00+09:00","app":"a.exe","title":"","input_active":true,"passive":false,"schema_version":1,"idempotency_key":"k"}` + "\n"
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	q, err := OpenQueue(dir, 50000, nil)
	if err != nil {
		t.Fatal(err)
	}
	recs, lines, err := q.Peek(500)
	if err != nil || len(recs) != 1 || lines != 2 {
		t.Fatalf("Peek = %v, %d, %v; want 1 record over 2 lines", recs, lines, err)
	}
	if err := q.RemoveFirst(lines); err != nil {
		t.Fatal(err)
	}
	if q.Len() != 0 {
		t.Errorf("Len after clearing = %d, want 0", q.Len())
	}
}

func TestQueueCapDropsOldest(t *testing.T) {
	dir := t.TempDir()
	q, err := OpenQueue(dir, 3, nil)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 5; i++ {
		if err := q.Append(queueRecord("app.exe", at(9, i, 0))); err != nil {
			t.Fatal(err)
		}
	}
	if q.Len() != 3 {
		t.Fatalf("Len = %d, want cap 3", q.Len())
	}
	recs, _, err := q.Peek(500)
	if err != nil {
		t.Fatal(err)
	}
	// The two oldest (09:00, 09:01) are gone; 09:02..09:04 remain.
	if !recs[0].Start.Equal(at(9, 2, 0)) || !recs[2].Start.Equal(at(9, 4, 0)) {
		t.Errorf("remaining starts = %v .. %v", recs[0].Start, recs[2].Start)
	}
}
