//go:build js && wasm

// One SSH transport per Wasm instance. The Worker supplies a byte stream
// and a private guest-session API. Only authenticated connections reach it.
package main

import (
	"bytes"
	"errors"
	"io"
	"net"
	"os"
	"regexp"
	"strings"
	"syscall/js"
	"time"

	"golang.org/x/crypto/ssh"
)

var bridge js.Value
var machineName = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,31}$`)

// Go must yield to the JS event loop while Worker I/O is pending.
func call(op string, args ...any) (js.Value, error) {
	result := make(chan []js.Value, 1)
	callback := js.FuncOf(func(_ js.Value, values []js.Value) any { result <- values; return nil })
	defer callback.Release()
	bridge.Call("invoke", op, js.ValueOf(args), callback)
	values := <-result
	if !values[0].Bool() {
		if values[1].Type() == js.TypeString {
			return js.Undefined(), errors.New(values[1].String())
		}
		return js.Undefined(), errors.New("worker I/O closed")
	}
	return values[1], nil
}

type endpoint string

func (e endpoint) Network() string { return "tcp" }
func (e endpoint) String() string  { return string(e) }

type reader string

func (r reader) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	v, err := call(string(r), len(p))
	if err != nil {
		return 0, err
	}
	if v.Length() == 0 {
		return 0, io.EOF
	}
	return js.CopyBytesToGo(p, v), nil
}

type writer string

func (w writer) Write(p []byte) (int, error) {
	b := js.Global().Get("Uint8Array").New(len(p))
	js.CopyBytesToJS(b, p)
	_, err := call(string(w), b)
	if err != nil {
		return 0, err
	}
	return len(p), nil
}

type transport struct {
	reader
	writer
}

func (transport) Close() error         { return nil } // Worker closes both streams in finally.
func (transport) LocalAddr() net.Addr  { return endpoint("gateway") }
func (transport) RemoteAddr() net.Addr { return endpoint("client") }

// The Worker owns the handshake, inactivity and absolute deadlines.
func (transport) SetDeadline(time.Time) error      { return nil }
func (transport) SetReadDeadline(time.Time) error  { return nil }
func (transport) SetWriteDeadline(time.Time) error { return nil }

type window struct{ Cols, Rows, Width, Height uint32 }

func (w window) valid() bool { return w.Cols > 0 && w.Rows > 0 && w.Cols <= 1000 && w.Rows <= 1000 }

func session(ch ssh.Channel, requests <-chan *ssh.Request, username string) {
	defer ch.Close()
	var term string
	var size window
	var pty, started bool
	done := make(chan struct{})
	for {
		select {
		case <-done:
			return
		case req, ok := <-requests:
			if !ok {
				return
			}
			accepted := false
			switch req.Type {
			case "pty-req":
				var p struct {
					Term                      string
					Cols, Rows, Width, Height uint32
					Modes                     string
				}
				if !started && !pty && ssh.Unmarshal(req.Payload, &p) == nil && len(p.Term) <= 64 {
					size = window{p.Cols, p.Rows, p.Width, p.Height}
					// OpenSSH can request a PTY from a pipe with a zero-sized window.
					if size.Cols == 0 {
						size.Cols = 80
					}
					if size.Rows == 0 {
						size.Rows = 24
					}
					if size.valid() {
						term = p.Term
						pty = true
						accepted = true
					}
				}
			case "window-change":
				var w window
				if pty && ssh.Unmarshal(req.Payload, &w) == nil && w.valid() {
					size = w
					if started {
						_, _ = call("resize", int(w.Cols), int(w.Rows))
					}
					accepted = true
				}
			case "shell", "exec":
				var cmd struct{ Command string }
				valid := len(req.Payload) == 0 && req.Type == "shell"
				if req.Type == "exec" {
					valid = ssh.Unmarshal(req.Payload, &cmd) == nil && len(cmd.Command) <= 32768 && !strings.ContainsRune(cmd.Command, 0)
				}
				if !started && valid {
					_, err := call("start", username, req.Type, cmd.Command, pty, term, int(size.Cols), int(size.Rows))
					if err != nil {
						req.Reply(true, nil)
						io.WriteString(ch.Stderr(), err.Error()+"\r\n")
						ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{75}))
						return
					}
					started = true
					accepted = true
					req.Reply(true, nil)
					go func() {
						defer close(done)
						go func() { io.Copy(writer("stdin"), ch); _, _ = call("eof") }()
						stderr := make(chan struct{})
						go func() { io.Copy(ch.Stderr(), reader("stderr")); close(stderr) }()
						io.Copy(ch, reader("stdout"))
						<-stderr
						code := uint32(255)
						if status, err := call("status"); err == nil {
							code = uint32(status.Int())
						}
						ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{code}))
						ch.CloseWrite()
					}()
					continue
				}
			}
			req.Reply(accepted, nil)
		}
	}
}

func main() {
	bridge = js.Global().Get("sshTransports").Call("get", os.Args[1])
	signer, err := ssh.ParsePrivateKey([]byte(bridge.Get("hostKey").String()))
	if err != nil {
		return
	}
	authorizedKey, _, options, rest, err := ssh.ParseAuthorizedKey([]byte(bridge.Get("authorizedKey").String()))
	if err != nil || len(options) != 0 || len(bytes.TrimSpace(rest)) != 0 {
		return
	}
	config := &ssh.ServerConfig{
		MaxAuthTries: 4, ServerVersion: "SSH-2.0-Unkernel",
		PublicKeyAuthAlgorithms: ssh.SupportedAlgorithms().PublicKeyAuths,
		PublicKeyCallback: func(meta ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
			if _, cert := key.(*ssh.Certificate); cert {
				return nil, errors.New("use a plain public key")
			}
			if !machineName.MatchString(meta.User()) || !bytes.Equal(key.Marshal(), authorizedKey.Marshal()) {
				return nil, errors.New("access denied")
			}
			return nil, nil
		},
	}
	config.AddHostKey(signer)
	conn, channels, requests, err := ssh.NewServerConn(transport{reader("read"), writer("write")}, config)
	if err != nil {
		return
	}
	defer conn.Close()
	// NewServerConn has now checked the signature over this session's SSH
	// exchange. A public-key probe alone never returns a ServerConn.
	if _, err = call("authenticated"); err != nil {
		return
	}
	go ssh.DiscardRequests(requests)
	finished := make(chan struct{})
	used := false
	for {
		select {
		case <-finished:
			return
		case incoming, ok := <-channels:
			if !ok {
				return
			}
			if used || incoming.ChannelType() != "session" {
				incoming.Reject(ssh.Prohibited, "one shell or exec session per connection")
				continue
			}
			ch, reqs, err := incoming.Accept()
			if err != nil {
				return
			}
			used = true
			go func() { defer close(finished); session(ch, reqs, conn.User()) }()
		}
	}
}
