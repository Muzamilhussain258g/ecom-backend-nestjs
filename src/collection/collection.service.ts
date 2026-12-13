import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from 'generated/prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import { MediaService } from '@/media/media.service';
import {
  CollectionCoverImageDto,
  CreateCollectionDto,
} from './dto/create-collection.dto';
import { UpdateCollectionDto } from './dto/update-collection.dto';

const collectionInclude = {
  media: { include: { media: true } },
  products: {
    orderBy: [{ position: 'asc' }, { id: 'asc' }],
    include: { product: true },
  },
} satisfies Prisma.CollectionInclude;

@Injectable()
export class CollectionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mediaService: MediaService,
  ) {}

  findAll() {
    return this.prisma.collection.findMany({
      where: { isActive: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      include: collectionInclude,
    });
  }

  async findOne(slug: string) {
    const collection = await this.prisma.collection.findUnique({
      where: { slug },
      include: collectionInclude,
    });
    if (!collection) {
      throw new NotFoundException(`Collection with slug ${slug} not found`);
    }
    return collection;
  }

  async create(dto: CreateCollectionDto) {
    this.validateProductPositions(dto);
    await this.ensureProductsExist(
      dto.products.map(({ productId }) => productId),
    );
    const cover = await this.resolveCoverImage(dto.coverImage);

    try {
      // Nested writes make collection, media and both join tables atomic.
      return await this.prisma.collection.create({
        data: {
          name: dto.name,
          slug: this.createSlug(dto.name),
          description: dto.description,
          isActive: dto.isActive,
          products: { create: dto.products },
          media: cover ? { create: cover } : undefined,
        },
        include: collectionInclude,
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException('Collection already exists');
      }
      throw error;
    }
  }

  async update(id: number, dto: UpdateCollectionDto) {
    const { name, description, isActive, products, coverImage } = dto;
    if (products !== undefined) {
      this.validateProductPositions({ products });
      await this.ensureProductsExist(
        products.map(({ productId }) => productId),
      );
    }
    const cover = await this.resolveCoverImage(coverImage);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const collection = await tx.collection.update({
          where: { id },
          data: {
            name,
            description,
            isActive,
            updatedAt: new Date(),
            media: cover
              ? { upsert: { create: cover, update: cover } }
              : undefined,
          },
          include: collectionInclude,
        });

        if (products === undefined) return collection;

        await tx.collectionProduct.deleteMany({ where: { collectionId: id } });
        return tx.collection.update({
          where: { id },
          data: { products: { create: products } },
          include: collectionInclude,
        });
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === 'P2025') {
          throw new NotFoundException(`Collection with ID ${id} not found`);
        }
        if (error.code === 'P2002') {
          throw new ConflictException(
            'Collection update conflicts with existing data',
          );
        }
      }
      throw error;
    }
  }

  async remove(id: number) {
    try {
      return await this.prisma.collection.delete({ where: { id } });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2025'
      ) {
        throw new NotFoundException(`Collection with ID ${id} not found`);
      }
      throw error;
    }
  }

  private async resolveCoverImage(image?: CollectionCoverImageDto) {
    if (!image) return undefined;

    const { providerPublicId, altText } = image;
    const verified = await this.mediaService.verifyMediaBatch([
      providerPublicId,
    ]);
    const cover = verified.get(providerPublicId);
    if (!cover) throw new BadRequestException('Invalid collection cover image');

    return {
      altText: altText ?? null,
      media: {
        connectOrCreate: {
          where: { providerPublicId },
          create: cover,
        },
      },
    };
  }

  private validateProductPositions(
    dto: Pick<CreateCollectionDto, 'products'>,
  ): void {
    const positions = dto.products.map(({ position }) => position);
    if (new Set(positions).size !== positions.length) {
      throw new BadRequestException(
        'Collection product positions must be unique',
      );
    }
  }

  private async ensureProductsExist(productIds: number[]): Promise<void> {
    const count = await this.prisma.product.count({
      where: { id: { in: productIds } },
    });
    if (count !== new Set(productIds).size) {
      throw new NotFoundException(
        'One or more collection products do not exist',
      );
    }
  }

  private createSlug(name: string): string {
    const slug = name
      .normalize('NFKD')
      .toLowerCase()
      .trim()
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
      .replace(/^-+|-+$/g, '');
    if (!slug) throw new BadRequestException('Invalid collection name');
    return slug;
  }
}
