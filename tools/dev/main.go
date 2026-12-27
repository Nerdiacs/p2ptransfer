// Command dev watches frontend and Go sources, rebuilds the dev binary, and
// restarts it. The server's dev-only reload endpoint tells open browsers when
// a successful build is available.
package main

import (
	"flag"
	"fmt"
	"log"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

const stopTimeout = 5 * time.Second

type config struct {
	root      string
	serverBin string
	minifyBin string
	poll      time.Duration
	quiet     time.Duration
}

type runner struct {
	cfg  config
	log  *log.Logger
	proc *serverProcess
	seq  uint64
}

type serverProcess struct {
	cmd  *exec.Cmd
	done chan error
}

func main() {
	root := flag.String("root", ".", "source root to watch")
	serverBin := flag.String("server-bin", filepath.Join(os.TempDir(), "p2ptransfer-dev"), "temporary dev server binary")
	minifyBin := flag.String("minify-bin", filepath.Join(os.TempDir(), "p2ptransfer-dev-minify"), "temporary minifier binary")
	poll := flag.Duration("poll", 200*time.Millisecond, "source polling interval")
	quiet := flag.Duration("quiet", 250*time.Millisecond, "wait after the last change before rebuilding")
	flag.Parse()

	absRoot, err := filepath.Abs(*root)
	if err != nil {
		log.Fatalf("resolve root: %v", err)
	}
	r := &runner{
		cfg: config{
			root:      absRoot,
			serverBin: *serverBin,
			minifyBin: *minifyBin,
			poll:      *poll,
			quiet:     *quiet,
		},
		log: log.New(os.Stderr, "dev: ", log.LstdFlags),
	}
	if err := r.run(); err != nil {
		r.log.Printf("fatal: %v", err)
		os.Exit(1)
	}
}

func (r *runner) run() error {
	snap, err := scan(r.cfg.root)
	if err != nil {
		return err
	}

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(sigCh)

	pending, pendingWeb := true, true
	lastChange := time.Now().Add(-r.cfg.quiet)
	ticker := time.NewTicker(r.cfg.poll)
	defer ticker.Stop()

	for {
		select {
		case sig := <-sigCh:
			r.stopServer()
			r.log.Printf("stopping (%s)", sig)
			return nil
		case err := <-r.done():
			r.proc = nil
			if err != nil {
				r.log.Printf("server exited: %v", err)
			} else {
				r.log.Printf("server exited")
			}
		case now := <-ticker.C:
			next, err := scan(r.cfg.root)
			if err != nil {
				r.log.Printf("scan failed: %v", err)
				continue
			}
			changedNow, web := changed(snap, next)
			if changedNow {
				snap = next
				pending = true
				pendingWeb = pendingWeb || web
				lastChange = now
				continue
			}
			if !pending || now.Sub(lastChange) < r.cfg.quiet {
				continue
			}

			rebuildWeb := pendingWeb
			pending, pendingWeb = false, false
			if rebuildWeb {
				r.log.Printf("rebuilding website assets and server")
				if err := r.buildWeb(); err != nil {
					r.log.Printf("website build failed; keeping the previous server: %v", err)
					continue
				}
			} else {
				r.log.Printf("rebuilding server")
			}
			if err := r.buildServer(); err != nil {
				r.log.Printf("server build failed; keeping the previous server: %v", err)
				continue
			}
			if err := r.restartServer(); err != nil {
				r.log.Printf("server start failed: %v", err)
			}
		}
	}
}

func (r *runner) done() <-chan error {
	if r.proc == nil {
		return nil
	}
	return r.proc.done
}

func (r *runner) buildWeb() error {
	minifyDir := filepath.Join(r.cfg.root, "tools", "minify")
	if err := r.runCommand(minifyDir, "go", "build", "-trimpath", "-buildvcs=false", "-o", r.cfg.minifyBin, "."); err != nil {
		return fmt.Errorf("build minifier: %w", err)
	}
	if err := r.runCommand(r.cfg.root, r.cfg.minifyBin,
		"-web", filepath.Join(r.cfg.root, "web"),
		"-mode", "dev",
		"-out", filepath.Join(r.cfg.root, "dist", "dev", "web"),
	); err != nil {
		return fmt.Errorf("build web assets: %w", err)
	}
	return nil
}

func (r *runner) buildServer() error {
	if err := r.runCommand(r.cfg.root, "go", "build", "-trimpath", "-buildvcs=false", "-tags", "dev", "-o", r.cfg.serverBin, "./cmd/p2ptransfer"); err != nil {
		return fmt.Errorf("go build: %w", err)
	}
	return nil
}

func (r *runner) runCommand(dir, name string, args ...string) error {
	cmd := exec.Command(name, args...)
	cmd.Dir = dir
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	return cmd.Run()
}

func (r *runner) restartServer() error {
	r.stopServer()
	r.seq++
	buildID := fmt.Sprintf("%d-%d", time.Now().UnixNano(), r.seq)
	cmd := exec.Command(r.cfg.serverBin)
	cmd.Dir = r.cfg.root
	cmd.Env = serverEnv(buildID)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		return err
	}
	proc := &serverProcess{cmd: cmd, done: make(chan error, 1)}
	go func() {
		proc.done <- cmd.Wait()
	}()
	r.proc = proc
	r.log.Printf("server started (build %s)", buildID)
	return nil
}

func (r *runner) stopServer() {
	proc := r.proc
	r.proc = nil
	if proc == nil || proc.cmd.Process == nil {
		return
	}
	_ = proc.cmd.Process.Signal(syscall.SIGTERM)
	timer := time.NewTimer(stopTimeout)
	defer timer.Stop()
	select {
	case <-proc.done:
	case <-timer.C:
		_ = proc.cmd.Process.Kill()
		<-proc.done
	}
}

func serverEnv(buildID string) []string {
	env := make([]string, 0, len(os.Environ())+1)
	for _, item := range os.Environ() {
		if !strings.HasPrefix(item, "P2PTRANSFER_DEV_BUILD=") {
			env = append(env, item)
		}
	}
	return append(env, "P2PTRANSFER_DEV_BUILD="+buildID)
}
