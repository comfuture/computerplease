// Verify that Go accepts the public CA embedded in the Worker. Pass a PEM
// file to check a newly generated certificate instead of the tracked one.
package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/x509"
	"encoding/pem"
	"fmt"
	"os"
	"strconv"
	"strings"
)

func check(path string) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	if strings.HasSuffix(path, ".ts") {
		const prefix = "export const CA_CERT_PEM = "
		source, ok := strings.CutPrefix(strings.TrimSpace(string(data)), prefix)
		if !ok {
			return fmt.Errorf("could not find the CA export")
		}
		unquoted, err := strconv.Unquote(strings.TrimSuffix(source, ";"))
		if err != nil {
			return err
		}
		data = []byte(unquoted)
	}
	block, rest := pem.Decode(data)
	if block == nil || block.Type != "CERTIFICATE" || len(strings.TrimSpace(string(rest))) != 0 {
		return fmt.Errorf("expected exactly one PEM certificate")
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return err
	}
	key, ok := cert.PublicKey.(*ecdsa.PublicKey)
	if !ok || key.Curve != elliptic.P256() {
		return fmt.Errorf("expected a P-256 public key")
	}
	if !cert.IsCA || cert.KeyUsage&x509.KeyUsageCertSign == 0 {
		return fmt.Errorf("certificate cannot sign leaf certificates")
	}
	return cert.CheckSignatureFrom(cert)
}

func main() {
	path := "src/mitm-ca-cert.ts"
	if len(os.Args) == 2 {
		path = os.Args[1]
	} else if len(os.Args) > 2 {
		fmt.Fprintln(os.Stderr, "usage: go run ./scripts/check-mitm-ca.go [certificate.pem]")
		os.Exit(2)
	}
	if err := check(path); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Println("Go accepted the self-signed P-256 CA")
}
