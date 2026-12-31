// secret-store.mjs keeps the Secrets Manager client's shape; see services/shared/secret-store.mjs.
export { SecretsManagerClient, GetSecretValueCommand, PutSecretValueCommand, CreateSecretCommand, ListSecretsCommand } from "@aws-sdk/client-secrets-manager";
