# 따뜨시 → Google Cloud Run (서울 리전) 배포
# 사용: powershell -File scripts\deploy-cloudrun.ps1 -Project <프로젝트ID>
# 준비: gcloud 설치, `gcloud auth login` 완료, 프로젝트에 결제 계정 연결
param(
  [Parameter(Mandatory = $true)][string]$Project,
  [string]$Region = 'asia-northeast3',   # 서울
  [string]$Service = 'ttatteusi'
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

# .env → Cloud Run 환경변수 파일 (키 값은 화면에 출력하지 않음, 배포 후 바로 삭제)
$envFile = Join-Path $env:TEMP "ttatteusi-env-$([guid]::NewGuid()).yaml"
$lines = Get-Content (Join-Path $root '.env') | Where-Object { $_ -match '^\s*([A-Z0-9_]+)\s*=\s*(.+?)\s*$' } | ForEach-Object {
  $k = $Matches[1]; $v = $Matches[2].Trim('"', "'")
  if ($v -and $k -ne 'PORT') { "${k}: '" + ($v -replace "'", "''") + "'" }
}
Set-Content -Path $envFile -Value $lines -Encoding utf8
Write-Host "환경변수 $($lines.Count)개 준비 (값은 표시하지 않음)"

try {
  gcloud config set project $Project | Out-Null
  gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com
  # max-instances 1: 요청 제한·카카오 일일 사용량 보호가 서버 메모리 기준이라 한 대로 운영
  gcloud run deploy $Service --source . --region $Region --allow-unauthenticated `
    --env-vars-file $envFile --memory 1Gi --cpu 1 --max-instances 1 --min-instances 0 --timeout 120
} finally {
  Remove-Item $envFile -Force -ErrorAction SilentlyContinue
}
$url = gcloud run services describe $Service --region $Region --format 'value(status.url)'
Write-Host "배포 주소: $url"
Write-Host "상태 확인: $url/healthz"
