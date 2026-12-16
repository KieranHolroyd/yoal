// A Go web server for Yoal's process runtime. It uses only the standard library.
//
// With socket activation on (the default), Yoal holds the listening socket and passes it as file
// descriptor 3 with LISTEN_FDS=1, so the app can stop after idle minutes and start again on the
// next request. With socket activation off, Yoal sets PORT and HOST instead. This server handles
// both, and runs the same way on your laptop (`go run .` listens on :3000).
package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"runtime"
	"strconv"
	"syscall"
	"time"
)

var started = time.Now()

func main() {
	listener, how, err := listen()
	if err != nil {
		log.Fatalf("listen: %v", err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = w.Write([]byte("ok\n"))
	})
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"message":   "Hello from Go on Yoal",
			"go":        runtime.Version(),
			"listening": how,
			"uptime":    time.Since(started).Round(time.Millisecond).String(),
			"path":      r.URL.Path,
		})
	})

	server := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}

	// Yoal stops the unit with SIGTERM (and after an idle stop); finish in-flight requests first.
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdown)
	}()

	log.Printf("serving on %s", how)
	if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("serve: %v", err)
	}
}

// listen adopts the socket systemd passed (fd 3), or listens on HOST:PORT.
func listen() (net.Listener, string, error) {
	if fds, _ := strconv.Atoi(os.Getenv("LISTEN_FDS")); fds >= 1 {
		if pid, _ := strconv.Atoi(os.Getenv("LISTEN_PID")); pid == 0 || pid == os.Getpid() {
			// Clear them so a child process never tries to adopt the same socket.
			os.Unsetenv("LISTEN_FDS")
			os.Unsetenv("LISTEN_PID")
			os.Unsetenv("LISTEN_FDNAMES")
			file := os.NewFile(3, "activated-socket")
			listener, err := net.FileListener(file)
			if err != nil {
				return nil, "", err
			}
			_ = file.Close() // FileListener duplicated it
			return listener, "activated socket (fd 3)", nil
		}
	}
	port := os.Getenv("PORT")
	if port == "" {
		port = "3000"
	}
	address := net.JoinHostPort(os.Getenv("HOST"), port)
	listener, err := net.Listen("tcp", address)
	return listener, address, err
}
