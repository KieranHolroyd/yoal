/**
 * Imported first by the AWS form's driver: every lab module it loads afterwards (`lib/nodes.ts`,
 * `lib/api.ts`) then reaches nodes over SSH, as a scenario run with `YOAL_LAB_FORM=aws` does.
 */
process.env.YOAL_LAB_FORM = 'aws';
