export enum Inputs {
  Name = 'name',
  Path = 'path',
  GitHubToken = 'github-token',
  Repository = 'repository',
  RunID = 'run-id',
  Pattern = 'pattern',
  MergeMultiple = 'merge-multiple',
  ArtifactIds = 'artifact-ids',
  SkipDecompress = 'skip-decompress',
  DigestMismatch = 'digest-mismatch',
  IpfsUpload = 'ipfs-upload',
  IpfsApiUrl = 'ipfs-api-url',
  IpfsApiAuth = 'ipfs-api-auth',
  IpfsSource = 'ipfs-source',
  IpfsPin = 'ipfs-pin',
  IpfsCidVersion = 'ipfs-cid-version',
  IpfsGatewayUrl = 'ipfs-gateway-url',
  IpfsAllowInsecure = 'ipfs-allow-insecure',
  IpfsRetries = 'ipfs-retries',
  IpfsTimeout = 'ipfs-timeout'
}

export enum DigestMismatchBehavior {
  Ignore = 'ignore',
  Info = 'info',
  Warn = 'warn',
  Error = 'error'
}

export enum Outputs {
  DownloadPath = 'download-path',
  IpfsCid = 'ipfs-cid',
  IpfsCids = 'ipfs-cids',
  IpfsUrl = 'ipfs-url'
}
