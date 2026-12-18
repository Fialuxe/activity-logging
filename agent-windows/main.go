// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

// Command activity-agent is a Windows foreground-activity logger for the
// activity-logging base (see ../DESIGN.md).
//
// It polls the foreground window every few seconds, turns changes into
// interval records, queues them locally, and batch-posts them to the
// ingest Worker. It records app exe name, window title, idle and lock
// state only — no keystrokes, no screenshots, no page content (§9).
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"
)

var errUnsupportedPlatform = errors.New("activity-agent only runs on Windows")

func main() {
	os.Exit(run())
}

// run is main without os.Exit, so deferred cleanup runs before exit.
// It returns the process exit code.
func run() int {
	fs := flag.NewFlagSet("activity-agent", flag.ContinueOnError)
	configPath := fs.String("config", "", "path to config.json (default: next to the exe)")
	install := fs.Bool("install-autostart", false, "register HKCU Run autostart for this exe and exit")
	uninstall := fs.Bool("uninstall-autostart", false, "remove HKCU Run autostart and exit")
	showVersion := fs.Bool("version", false, "print version and exit")
	if err := fs.Parse(os.Args[1:]); err != nil {
		return 2
	}

	exePath, err := os.Executable()
	if err != nil {
		fmt.Fprintf(os.Stderr, "cannot locate own exe: %v\n", err)
		return 1
	}
	if resolved, err := filepath.EvalSymlinks(exePath); err == nil {
		exePath = resolved
	}
	exeDir := filepath.Dir(exePath)

	switch {
	case *showVersion:
		fmt.Printf("activity-agent %s\n", agentVersion)
		notify("activity-agent", "version "+agentVersion, false)
		return 0
	case *install:
		if err := installAutostart(exePath); err != nil {
			fmt.Fprintf(os.Stderr, "install autostart: %v\n", err)
			notify("activity-agent", "Failed to install autostart: "+err.Error(), true)
			return 1
		}
		fmt.Printf("autostart installed: %s\n", exePath)
		notify("activity-agent", "Autostart installed.\n"+exePath, false)
		return 0
	case *uninstall:
		if err := uninstallAutostart(); err != nil {
			fmt.Fprintf(os.Stderr, "uninstall autostart: %v\n", err)
			notify("activity-agent", "Failed to remove autostart: "+err.Error(), true)
			return 1
		}
		fmt.Println("autostart removed")
		notify("activity-agent", "Autostart removed.", false)
		return 0
	}

	cfgFile := *configPath
	if cfgFile == "" {
		cfgFile = filepath.Join(exeDir, "config.json")
	}
	cfg, err := loadConfig(cfgFile)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%v\n", err)
		notify("activity-agent", err.Error(), true)
		return 1
	}

	queueDir := resolveQueueDir(cfg.QueueDir, os.Getenv("LOCALAPPDATA"), exeDir)
	logger, closeLog, err := openLogger(queueDir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%v\n", err)
		notify("activity-agent", err.Error(), true)
		return 1
	}
	defer closeLog()

	release, alreadyRunning, err := acquireSingleInstance()
	if err != nil {
		logger.Printf("single-instance mutex: %v (continuing anyway)", err)
	} else if alreadyRunning {
		logger.Printf("another instance is already running; exiting")
		return 0
	} else {
		defer release()
	}

	queue, err := OpenQueue(queueDir, cfg.QueueMaxLines, logger)
	if err != nil {
		logger.Printf("open queue: %v", err)
		notify("activity-agent", err.Error(), true)
		return 1
	}

	logger.Printf("activity-agent %s starting: device=%s endpoint=%s poll=%ds queue=%s",
		agentVersion, cfg.Device, cfg.Endpoint, cfg.PollSeconds, queue.Path())

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	sender := NewSender(cfg, queue, logger)
	senderDone := make(chan struct{})
	go func() {
		defer close(senderDone)
		senderLoop(ctx, cfg, sender, logger)
	}()

	builder := NewBuilder(cfg)
	pollErr := pollLoop(ctx, cfg, builder, queue, logger)

	// Shutdown: close the open interval, queue it, and make one
	// best-effort flush. Whatever does not get sent stays in the queue
	// for the next run.
	for _, rec := range builder.Close(time.Now()) {
		if err := queue.Append(rec); err != nil {
			logger.Printf("queue final record: %v", err)
		}
	}
	flushCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	if err := sender.Flush(flushCtx); err != nil {
		logger.Printf("final flush (records stay queued): %v", err)
	}
	cancel()
	<-senderDone
	logger.Printf("activity-agent stopped; %d record(s) left in queue", queue.Len())
	if pollErr != nil {
		return 1
	}
	return 0
}

// pollLoop samples the foreground state and queues completed intervals
// until ctx is cancelled. Sampling is a handful of Win32 calls every few
// seconds; CPU use is negligible (DESIGN.md §5). It returns
// errUnsupportedPlatform on non-Windows builds, and nil otherwise.
func pollLoop(ctx context.Context, cfg Config, builder *Builder, queue *Queue, logger *log.Logger) error {
	ticker := time.NewTicker(time.Duration(cfg.PollSeconds) * time.Second)
	defer ticker.Stop()
	lastErr := ""
	for {
		sample, err := sampleForeground()
		if err != nil {
			if errors.Is(err, errUnsupportedPlatform) {
				logger.Printf("%v", err)
				notify("activity-agent", err.Error(), true)
				return err
			}
			// Log each distinct sampling error once, not every poll.
			if err.Error() != lastErr {
				logger.Printf("sample foreground: %v", err)
				lastErr = err.Error()
			}
		} else {
			lastErr = ""
			for _, rec := range builder.Observe(sample) {
				if err := queue.Append(rec); err != nil {
					logger.Printf("queue record: %v", err)
				}
			}
		}
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		}
	}
}

// senderLoop flushes the queue and sends heartbeats on their schedules,
// with exponential backoff after flush failures. It attempts both once
// at startup: the flush drains a previous run's backlog, and the
// heartbeat proves the setup works without waiting 15 minutes.
func senderLoop(ctx context.Context, cfg Config, sender *Sender, logger *log.Logger) {
	flushTimer := time.NewTimer(0)
	heartbeatTimer := time.NewTimer(0)
	defer flushTimer.Stop()
	defer heartbeatTimer.Stop()
	failures := 0
	for {
		select {
		case <-ctx.Done():
			return
		case <-flushTimer.C:
			err := sender.Flush(ctx)
			if err != nil {
				if ctx.Err() != nil {
					return
				}
				delay := backoffDelay(failures)
				failures++
				logger.Printf("flush failed (retry in %s): %v", delay, err)
				flushTimer.Reset(delay)
			} else {
				failures = 0
				flushTimer.Reset(time.Duration(cfg.FlushSeconds) * time.Second)
			}
		case <-heartbeatTimer.C:
			if err := sender.Heartbeat(ctx); err != nil {
				if ctx.Err() != nil {
					return
				}
				logger.Printf("heartbeat failed: %v", err)
			}
			heartbeatTimer.Reset(time.Duration(cfg.HeartbeatSeconds) * time.Second)
		}
	}
}

// openLogger writes to agent.log in the queue directory (the exe is a
// GUI-subsystem binary with no console on autostart) and mirrors to
// stderr when there is one. The log is rotated once at startup if it has
// grown past 1 MiB, keeping one previous file.
func openLogger(dir string) (*log.Logger, func(), error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, nil, fmt.Errorf("create log dir: %w", err)
	}
	path := filepath.Join(dir, "agent.log")
	if info, err := os.Stat(path); err == nil && info.Size() > 1<<20 {
		_ = os.Rename(path, path+".old")
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return nil, nil, fmt.Errorf("open log file: %w", err)
	}
	logger := log.New(io.MultiWriter(f, os.Stderr), "", log.LstdFlags)
	return logger, func() { _ = f.Close() }, nil
}
