import { Transform } from 'class-transformer';
import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class MediaReferenceDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  providerPublicId!: string;
}

export class ImageReferenceDto extends MediaReferenceDto {
  @IsOptional()
  @IsString()
  @MaxLength(250)
  altText?: string;
}
