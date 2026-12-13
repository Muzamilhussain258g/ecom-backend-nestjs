import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { RedisCacheService } from '@/common/cache/redis-cache.service';
import { Prisma } from 'generated/prisma/client';
import { PrismaService } from 'prisma/prisma.service';
import { CategoryPaginationDto } from './dto/category-pagination.dto';
import { CreateCategoryDto } from './dto/create-category.dto';
import { UpdateCategoryDto } from './dto/update-category.dto';
import { CategoryQueryNode } from './types/category-tree-node.type';
import { MediaService } from '@/media/media.service';

const categorySummarySelect = {
  id: true,
  categoryName: true,
  slug: true,
  parentId: true,
  _count: {
    select: {
      productCategories: true,
    },
  },
  media: { include: { media: true } },
} satisfies Prisma.CategorySelect;

type CategorySummaryRecord = Prisma.CategoryGetPayload<{
  select: typeof categorySummarySelect;
}>;

export interface CategoryListResult {
  categories: CategoryQueryNode[];
  meta: {
    parentId: number | null;
    depth: number;
    pagination: {
      page: number;
      limit: number;
      total: number;
      totalPages: number;
      hasNextPage: boolean;
      hasPreviousPage: boolean;
    };
  };
}

@Injectable()
export class CategoryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mediaService: MediaService,
    @Optional() private readonly cache?: RedisCacheService,
  ) { }

  findAll(dto: CategoryPaginationDto): Promise<CategoryListResult> {
    const { parentId, depth, page, limit } = dto;
    const load = () => this.loadList(dto);
    return this.cache
      ? this.cache.rememberCatalog(
          'categories',
          JSON.stringify([parentId ?? null, depth, page, limit]),
          300,
          load,
        )
      : load();
  }

  private async loadList({
    parentId,
    depth,
    page,
    limit,
  }: CategoryPaginationDto): Promise<CategoryListResult> {
    const skip = (page - 1) * limit;
    const selectedParentId = parentId ?? null;

    const categorySelect = this.buildCategorySelect(depth);
    const [categories, total] = await this.prisma.$transaction([
      this.prisma.category.findMany({
        where: { parentId: selectedParentId },
        orderBy: [{ categoryName: 'asc' }, { id: 'asc' }],
        skip,
        take: limit,
        select: categorySelect,
      }),
      this.prisma.category.count({
        where: { parentId: selectedParentId },
      }),
    ]);

    const totalPages = Math.ceil(total / limit);

    return {
      categories: categories as unknown as CategoryQueryNode[],
      meta: {
        parentId: selectedParentId,
        depth,
        pagination: {
          page,
          limit,
          total,
          totalPages,
          hasNextPage: page < totalPages,
          hasPreviousPage: page > 1 && totalPages > 0,
        },
      },
    };
  }

  async findOne(id: number) {
    const category = await this.prisma.category.findUnique({
      where: { id },
      select: {
        ...categorySummarySelect,
        parent: { select: categorySummarySelect },
        children: {
          orderBy: [{ categoryName: 'asc' }, { id: 'asc' }],
          select: categorySummarySelect,
        },
      },
    });

    if (!category) {
      throw new NotFoundException(`Category with id ${id} not found`);
    }

    return {
      ...this.toSummary(category),
      parent: category.parent ? this.toSummary(category.parent) : null,
      children: category.children.map((child) => this.toSummary(child)),
    };
  }

  async create(dto: CreateCategoryDto) {
    const parentId = dto.parentId ?? null;

    await this.ensureParentExists(parentId);

    const slug = this.createSlug(dto.categoryName);
    await this.ensureUnique(dto.categoryName, slug, parentId);

    try {
      const image = dto.image
        ? await this.mediaService.resolveImageReference(dto.image)
        : undefined;
      const category = await this.prisma.category.create({
        data: {
          categoryName: dto.categoryName,
          slug,
          parentId,
          media: image ? { create: image } : undefined,
        },
        select: categorySummarySelect,
      });

      await this.cache?.invalidateCatalog('categories');
      return this.toSummary(category);
    } catch (error) {
      this.handleWriteError(error);
    }
  }

  async update(id: number, dto: UpdateCategoryDto) {
    if (
      dto.categoryName === undefined &&
      dto.parentId === undefined &&
      !dto.image
    ) {
      throw new BadRequestException(
        'Provide categoryName, parentId, or image to update the category',
      );
    }

    const current = await this.getExisting(id);
    const parentId =
      dto.parentId === undefined ? current.parentId : dto.parentId;
    const categoryName = dto.categoryName ?? current.categoryName;
    const slug = dto.categoryName
      ? this.createSlug(dto.categoryName)
      : current.slug;

    if (parentId === id) {
      throw new BadRequestException('A category cannot be its own parent');
    }

    await this.ensureNoHierarchyCycle(id, parentId);
    await this.ensureUnique(categoryName, slug, parentId, id);

    try {
      const image = dto.image
        ? await this.mediaService.resolveImageReference(dto.image)
        : undefined;
      const category = await this.prisma.category.update({
        where: { id },
        data: {
          categoryName: dto.categoryName,
          slug: dto.categoryName === undefined ? undefined : slug,
          parentId: dto.parentId,
          media: image
            ? { upsert: { create: image, update: image } }
            : undefined,
        },
        select: categorySummarySelect,
      });

      await this.cache?.invalidateCatalog('categories', 'products');
      return this.toSummary(category);
    } catch (error) {
      this.handleWriteError(error, id);
    }
  }

  async remove(id: number) {
    const category = await this.prisma.category.findUnique({
      where: { id },
      select: {
        id: true,
        _count: {
          select: {
            children: true,
            productCategories: true,
          },
        },
      },
    });

    if (!category) {
      throw new NotFoundException(`Category with id ${id} not found`);
    }

    if (category._count.children > 0) {
      throw new ConflictException('Delete or move child categories first');
    }

    if (category._count.productCategories > 0) {
      throw new ConflictException(
        'Remove the products assigned to this category first',
      );
    }

    try {
      const deletedCategory = await this.prisma.category.delete({
        where: { id },
        select: categorySummarySelect,
      });

      await this.cache?.invalidateCatalog('categories');
      return this.toSummary(deletedCategory);
    } catch (error) {
      this.handleWriteError(error, id);
    }
  }

  private buildCategorySelect(depth: number): Prisma.CategorySelect {
    return {
      ...categorySummarySelect,
      ...(depth > 1 && {
        children: {
          orderBy: [{ categoryName: 'asc' }, { id: 'asc' }],
          select: this.buildCategorySelect(depth - 1),
        },
      }),
    };
  }

  private toSummary(category: CategorySummaryRecord) {
    const image = category.media;
    return {
      id: category.id,
      categoryName: category.categoryName,
      slug: category.slug,
      parentId: category.parentId,
      productCount: category._count?.productCategories ?? 0,
      image: image
        ? {
            providerPublicId: image.media.providerPublicId,
            url: image.media.url,
            altText: image.altText,
          }
        : null,
    };
  }

  private async getExisting(id: number) {
    const category = await this.prisma.category.findUnique({ where: { id } });

    if (!category) {
      throw new NotFoundException(`Category with id ${id} not found`);
    }

    return category;
  }

  private async ensureParentExists(parentId: number | null) {
    if (parentId === null) return;

    const parent = await this.prisma.category.findUnique({
      where: { id: parentId },
      select: { id: true },
    });

    if (!parent) {
      throw new BadRequestException(
        `Parent category with id ${parentId} not found`,
      );
    }
  }

  private async ensureUnique(
    categoryName: string,
    slug: string,
    parentId: number | null,
    excludeId?: number,
  ) {
    const duplicate = await this.prisma.category.findFirst({
      where: {
        parentId,
        id: excludeId === undefined ? undefined : { not: excludeId },
        OR: [{ categoryName }, { slug }],
      },
      select: { id: true },
    });

    if (duplicate) {
      throw new ConflictException(
        'A category with this name already exists under the selected parent',
      );
    }
  }

  private async ensureNoHierarchyCycle(id: number, parentId: number | null) {
    let nextParentId = parentId;
    const visitedIds = new Set<number>();
    let isSelectedParent = true;

    while (nextParentId !== null) {
      if (nextParentId === id) {
        throw new BadRequestException(
          'A category cannot be moved under one of its descendants',
        );
      }

      if (visitedIds.has(nextParentId)) {
        throw new ConflictException('The category hierarchy is corrupted');
      }

      visitedIds.add(nextParentId);
      const parent = await this.prisma.category.findUnique({
        where: { id: nextParentId },
        select: { parentId: true },
      });

      if (!parent) {
        if (isSelectedParent) {
          throw new BadRequestException(
            `Parent category with id ${nextParentId} not found`,
          );
        }

        throw new ConflictException('The category hierarchy is corrupted');
      }

      isSelectedParent = false;
      nextParentId = parent.parentId;
    }
  }

  private createSlug(value: string): string {
    const slug = value
      .normalize('NFKD')
      .toLowerCase()
      .trim()
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
      .replace(/^-+|-+$/g, '');

    if (!slug) {
      throw new BadRequestException(
        'Category name must contain at least one letter or number',
      );
    }

    return slug;
  }

  private handleWriteError(error: unknown, id?: number): never {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === 'P2002') {
        throw new ConflictException(
          'A category with this name already exists under the selected parent',
        );
      }

      if (error.code === 'P2003') {
        throw new ConflictException(
          'The category is still referenced by another record',
        );
      }

      if (error.code === 'P2025' && id !== undefined) {
        throw new NotFoundException(`Category with id ${id} not found`);
      }
    }

    throw error;
  }
}
