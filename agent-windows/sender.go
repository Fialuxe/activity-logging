// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"sync"
	"time"
)

const (
	agentVersion = "1.0.0"
	// Records per POST. A long offline backlog drains in a few batches
	// instead of one huge request the Worker might reject.
	batchSize = 500
)

// Sender posts queued records to {endpoint}/ingest and liveness pings to
// {endpoint}/heartbeat (DESIGN.md §14-2 dead-man switch). A batch is
// removed from the queue only on a 2xx response; any failure leaves the
// queue untouched for the next retry, and the server's idempotency_key
// uniqueness (§3) makes re-sending an already-accepted batch harmless.
type Sender struct {
	cfg    Config
	queue  *Queue
	client *http.Client
	logger *log.Logger

	mu sync.Mutex // serializes Flush calls (ticker vs shutdown)
}

// NewSender returns a Sender posting to cfg.Endpoint with a 30-second
// per-request timeout, so a hung connection cannot stall the flush loop.
func NewSender(cfg Config, queue *Queue, logger *log.Logger) *Sender {
	return &Sender{
		cfg:    cfg,
		queue:  queue,
		client: &http.Client{Timeout: 30 * time.Second},
		logger: logger,
	}
}

type ingestRequest struct {
	Device  string   `json:"device"`
	SentAt  string   `json:"sent_at"`
	Records []Record `json:"records"`
}

type heartbeatRequest struct {
	Device     string `json:"device"`
	SentAt     string `json:"sent_at"`
	Version    string `json:"version"`
	QueueLines int    `json:"queue_lines"`
}

// Flush sends queued records in batches until the queue is empty or a
// send fails. It returns the first error encountered; records not yet
// acknowledged stay queued.
func (s *Sender) Flush(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for {
		records, lines, err := s.queue.Peek(batchSize)
		if err != nil {
			return err
		}
		if lines == 0 {
			return nil
		}
		if len(records) == 0 {
			// Only corrupt/empty lines at the head: clear them.
			if err := s.queue.RemoveFirst(lines); err != nil {
				return err
			}
			continue
		}
		body := ingestRequest{
			Device:  s.cfg.Device,
			SentAt:  time.Now().Format(time.RFC3339),
			Records: records,
		}
		if err := s.post(ctx, "/ingest", body); err != nil {
			return err
		}
		if err := s.queue.RemoveFirst(lines); err != nil {
			// The server has the records; failing to trim the queue only
			// means they will be re-sent and deduplicated by key.
			return fmt.Errorf("sent %d record(s) but could not trim queue: %w", len(records), err)
		}
		if s.logger != nil {
			s.logger.Printf("sent %d record(s), %d left in queue", len(records), s.queue.Len())
		}
	}
}

// Heartbeat posts one liveness ping. Failure is logged by the caller and
// otherwise ignored: the next scheduled ping is the retry.
func (s *Sender) Heartbeat(ctx context.Context) error {
	body := heartbeatRequest{
		Device:     s.cfg.Device,
		SentAt:     time.Now().Format(time.RFC3339),
		Version:    agentVersion,
		QueueLines: s.queue.Len(),
	}
	return s.post(ctx, "/heartbeat", body)
}

// post sends body as JSON to {endpoint}{path} with the device token and
// returns an error for any non-2xx response.
func (s *Sender) post(ctx context.Context, path string, body any) error {
	data, err := json.Marshal(body)
	if err != nil {
		return fmt.Errorf("marshal %s body: %w", path, err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.cfg.Endpoint+path, bytes.NewReader(data))
	if err != nil {
		return fmt.Errorf("build %s request: %w", path, err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+s.cfg.Token)
	req.Header.Set("User-Agent", "activity-agent/"+agentVersion)
	resp, err := s.client.Do(req)
	if err != nil {
		// Note: err contains the URL but never the Authorization header.
		return fmt.Errorf("POST %s: %w", path, err)
	}
	defer resp.Body.Close()
	snippet, _ := io.ReadAll(io.LimitReader(resp.Body, 256))
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		// 4xx (bad token, bad record) is treated like any other failure:
		// the queue is kept, so fixing the config lets the backlog drain
		// instead of silently discarding observed time.
		return fmt.Errorf("POST %s: server returned %s: %s", path, resp.Status, bytes.TrimSpace(snippet))
	}
	return nil
}

// backoffDelay is the retry delay after attempt consecutive flush
// failures (attempt starting at 0): 1m, 2m, 4m, ... capped at 30m.
// Pure function, unit-tested.
func backoffDelay(attempt int) time.Duration {
	if attempt < 0 {
		attempt = 0
	}
	if attempt > 5 {
		attempt = 5
	}
	d := time.Minute << attempt
	if d > 30*time.Minute {
		d = 30 * time.Minute
	}
	return d
}
