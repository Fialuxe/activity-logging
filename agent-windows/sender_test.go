// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func testSender(t *testing.T, endpoint string) (*Sender, *Queue) {
	t.Helper()
	cfg, err := parseConfig([]byte(`{"device":"win-home","endpoint":"` + endpoint + `","token":"test-token"}`))
	if err != nil {
		t.Fatal(err)
	}
	q, err := OpenQueue(t.TempDir(), 50000, nil)
	if err != nil {
		t.Fatal(err)
	}
	return NewSender(cfg, q, nil), q
}

func TestFlushPostsBatchAndTrimsQueue(t *testing.T) {
	var gotPath, gotAuth, gotContentType string
	var gotBody ingestRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotAuth = r.Header.Get("Authorization")
		gotContentType = r.Header.Get("Content-Type")
		data, _ := io.ReadAll(r.Body)
		if err := json.Unmarshal(data, &gotBody); err != nil {
			t.Errorf("decode ingest body: %v", err)
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	sender, q := testSender(t, srv.URL)
	if err := q.Append(queueRecord("Unity.exe", at(9, 0, 0))); err != nil {
		t.Fatal(err)
	}
	if err := q.Append(queueRecord("chrome.exe", at(9, 12, 0))); err != nil {
		t.Fatal(err)
	}
	if err := sender.Flush(context.Background()); err != nil {
		t.Fatal(err)
	}
	if gotPath != "/ingest" || gotAuth != "Bearer test-token" || gotContentType != "application/json" {
		t.Errorf("path=%q auth=%q content-type=%q", gotPath, gotAuth, gotContentType)
	}
	if gotBody.Device != "win-home" || gotBody.SentAt == "" || len(gotBody.Records) != 2 ||
		gotBody.Records[0].App != "Unity.exe" || gotBody.Records[1].App != "chrome.exe" {
		t.Errorf("body = %+v", gotBody)
	}
	if q.Len() != 0 {
		t.Errorf("queue not trimmed: %d left", q.Len())
	}
	// Flushing an empty queue is a no-op success.
	if err := sender.Flush(context.Background()); err != nil {
		t.Errorf("empty flush: %v", err)
	}
}

func TestFlushFailureKeepsQueue(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
	}))
	defer srv.Close()

	sender, q := testSender(t, srv.URL)
	if err := q.Append(queueRecord("Unity.exe", at(9, 0, 0))); err != nil {
		t.Fatal(err)
	}
	err := sender.Flush(context.Background())
	if err == nil || !strings.Contains(err.Error(), "401") {
		t.Fatalf("flush error = %v, want 401 mentioned", err)
	}
	if strings.Contains(err.Error(), "test-token") {
		t.Errorf("error leaks token: %v", err)
	}
	if q.Len() != 1 {
		t.Errorf("queue after failed flush = %d, want 1 kept", q.Len())
	}
}

func TestHeartbeat(t *testing.T) {
	var gotPath, gotAuth string
	var gotBody heartbeatRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotAuth = r.Header.Get("Authorization")
		data, _ := io.ReadAll(r.Body)
		if err := json.Unmarshal(data, &gotBody); err != nil {
			t.Errorf("decode heartbeat body: %v", err)
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()

	sender, q := testSender(t, srv.URL)
	if err := q.Append(queueRecord("Unity.exe", at(9, 0, 0))); err != nil {
		t.Fatal(err)
	}
	if err := sender.Heartbeat(context.Background()); err != nil {
		t.Fatal(err)
	}
	if gotPath != "/heartbeat" || gotAuth != "Bearer test-token" {
		t.Errorf("path=%q auth=%q", gotPath, gotAuth)
	}
	if gotBody.Device != "win-home" || gotBody.Version != agentVersion ||
		gotBody.SentAt == "" || gotBody.QueueLines != 1 {
		t.Errorf("heartbeat body = %+v", gotBody)
	}
}

func TestBackoffDelay(t *testing.T) {
	want := []time.Duration{
		1 * time.Minute, 2 * time.Minute, 4 * time.Minute,
		8 * time.Minute, 16 * time.Minute, 30 * time.Minute,
		30 * time.Minute, 30 * time.Minute,
	}
	for attempt, w := range want {
		if got := backoffDelay(attempt); got != w {
			t.Errorf("backoffDelay(%d) = %s, want %s", attempt, got, w)
		}
	}
	if got := backoffDelay(-1); got != time.Minute {
		t.Errorf("backoffDelay(-1) = %s", got)
	}
}
