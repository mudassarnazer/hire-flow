
$ErrorActionPreference = "Stop"

$root = Join-Path (Get-Location) "day7-modules"

Write-Host "`nSetting up Day 7 practical..." -ForegroundColor Cyan

New-Item -ItemType Directory -Force -Path $root | Out-Null

$packageJson = @'
{
  "type": "module"
}
'@

$mathJs = @'
export function add(a, b) {
    return a + b;
}

export function multiply(a, b) {
    return a * b;
}
'@

$appJs = @'
import { add, multiply } from "./math.js";

console.log("Addition:", add(10, 20));
console.log("Multiplication:", multiply(5, 4));
'@

Set-Content -Path (Join-Path $root "package.json") -Value $packageJson
Set-Content -Path (Join-Path $root "math.js") -Value $mathJs
Set-Content -Path (Join-Path $root "app.js") -Value $appJs

Write-Host "`nFiles created successfully:" -ForegroundColor Green
Get-ChildItem $root | Select-Object Name

Write-Host "`nRunning practical..." -ForegroundColor Cyan
node (Join-Path $root "app.js")
