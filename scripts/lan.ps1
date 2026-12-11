#Requires -Version 7.4
using namespace System.Security.Cryptography
using namespace System.Security.Cryptography.X509Certificates

param(
    [Parameter(Mandatory)]
    [ipaddress]$ListenAddress,
    [ValidateRange(1, 65535)]
    [int]$Port = 5443,
    [ValidateRange(1, 65535)]
    [int]$UpstreamPort = 5173
)

$ErrorActionPreference = 'Stop'
$address = $ListenAddress.IPAddressToString
$adapterAddress = Get-NetIPAddress -AddressFamily IPv4 -IPAddress $address -ErrorAction SilentlyContinue | Select-Object -First 1
if ([ipaddress]::IsLoopback($ListenAddress) -or -not $adapterAddress) {
    throw 'Use the IPv4 address assigned to your Wi-Fi or Ethernet interface.'
}

$certificateDirectory = Join-Path $env:LOCALAPPDATA "WebRtcLan\$address"
$caPath = Join-Path $certificateDirectory 'webrtc-ca.cer'
$leafPath = Join-Path $certificateDirectory 'server.pem'
$keyPath = Join-Path $certificateDirectory 'server-key.pem'
$certificateIsCurrent = $false
if ((Test-Path -LiteralPath $caPath) -and (Test-Path -LiteralPath $leafPath) -and (Test-Path -LiteralPath $keyPath)) {
    $savedLeaf = [X509Certificate2]::CreateFromPemFile($leafPath, $keyPath)
    try {
        $certificateIsCurrent = $savedLeaf.NotAfter -gt (Get-Date)
    } finally {
        $savedLeaf.Dispose()
    }
}

if (-not $certificateIsCurrent) {
    [void][IO.Directory]::CreateDirectory($certificateDirectory)
    $caKey = [RSA]::Create(2048)
    $serverKey = [RSA]::Create(2048)
    $ca = $null
    $leaf = $null
    try {
        $start = [DateTimeOffset]::FromUnixTimeSeconds([DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - 300)
        $end = $start.AddDays(90)
        $caRequest = [CertificateRequest]::new("CN=WebRTC LAN $address", $caKey, [HashAlgorithmName]::SHA256, [RSASignaturePadding]::Pkcs1)
        $caRequest.CertificateExtensions.Add([X509BasicConstraintsExtension]::new($true, $true, 0, $true))
        $caRequest.CertificateExtensions.Add([X509KeyUsageExtension]::new([X509KeyUsageFlags]::KeyCertSign, $true))
        $ca = $caRequest.CreateSelfSigned($start, $end)

        $leafRequest = [CertificateRequest]::new("CN=$address", $serverKey, [HashAlgorithmName]::SHA256, [RSASignaturePadding]::Pkcs1)
        $leafRequest.CertificateExtensions.Add([X509BasicConstraintsExtension]::new($false, $false, 0, $true))
        $leafRequest.CertificateExtensions.Add([X509KeyUsageExtension]::new([X509KeyUsageFlags]::DigitalSignature, $true))
        $usages = [OidCollection]::new()
        [void]$usages.Add([Oid]::new('1.3.6.1.5.5.7.3.1'))
        $leafRequest.CertificateExtensions.Add([X509EnhancedKeyUsageExtension]::new($usages, $false))
        $names = [SubjectAlternativeNameBuilder]::new()
        $names.AddIpAddress($ListenAddress)
        $leafRequest.CertificateExtensions.Add($names.Build())
        $leaf = $leafRequest.Create($ca, $start, $end, [RandomNumberGenerator]::GetBytes(16))

        [IO.File]::WriteAllText($keyPath, $serverKey.ExportPkcs8PrivateKeyPem())
        [IO.File]::WriteAllText($leafPath, $leaf.ExportCertificatePem())
        [IO.File]::WriteAllBytes($caPath, $ca.Export([X509ContentType]::Cert))
    } finally {
        if ($null -ne $leaf) { $leaf.Dispose() }
        if ($null -ne $ca) { $ca.Dispose() }
        $serverKey.Dispose()
        $caKey.Dispose()
    }
}

Set-Location -LiteralPath (Join-Path $PSScriptRoot '..')
npm.cmd run build
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$preview = @'
import { readFileSync } from 'node:fs'
import { BlockList, isIPv4 } from 'node:net'
import { preview } from 'vite'

const [host, port, upstream, prefixLength, certFile, keyFile] = process.argv.slice(1)
const health = await fetch('http://localhost:' + upstream, { signal: AbortSignal.timeout(2000) })
if (!health.ok) throw new Error('Run npm run dev before starting LAN preview.')
const subnet = new BlockList()
subnet.addSubnet(host, Number(prefixLength), 'ipv4')
const app = await preview({
  configFile: false,
  preview: {
    host,
    port: Number(port),
    strictPort: true,
    https: { cert: readFileSync(certFile), key: readFileSync(keyFile) },
    proxy: {
      '^/signal(?:[?]|$)': {
        target: 'ws://localhost:' + upstream,
        ws: true,
        configure(proxy) {
          proxy.on('proxyReqWs', (outgoing, incoming) => {
            const peer = incoming.socket.remoteAddress?.replace(/^::ffff:/, '') ?? ''
            const onSubnet = isIPv4(peer) && subnet.check(peer, 'ipv4')
            outgoing.setHeader('x-webrtc-lan-endpoint', onSubnet ? host + ' ' + peer : 'outside')
          })
        },
      },
    },
  },
})
app.printUrls()
'@
Write-Host "Phone trust certificate: $caPath"
node --input-type=module -e $preview $address $Port $UpstreamPort $adapterAddress.PrefixLength $leafPath $keyPath
exit $LASTEXITCODE
